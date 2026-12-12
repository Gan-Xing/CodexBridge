import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class JsonFileStore<T> {
  constructor(filePath: string, emptyValue: T) {
    this.filePath = filePath;
    this.emptyValue = emptyValue;
    this.ensureInitialized();
  }

  filePath: string;
  emptyValue: T;

  read(): T {
    this.ensureInitialized();
    const serialized = fs.readFileSync(this.filePath, 'utf8');
    try {
      return JSON.parse(serialized);
    } catch (primaryError) {
      return this.recoverFromLastGood(serialized, primaryError);
    }
  }

  write(value: T) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const serialized = `${JSON.stringify(value, null, 2)}\n`;
    writeFileAtomically(this.filePath, serialized);
    writeFileAtomically(this.lastGoodPath, serialized);
    return value;
  }

  ensureInitialized() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    if (!fs.existsSync(this.filePath)) {
      this.write(this.emptyValue);
    }
  }

  private get lastGoodPath() {
    return `${this.filePath}.last-good`;
  }

  private recoverFromLastGood(corruptContents: string, primaryError: unknown): T {
    let recoveredContents: string;
    let recoveredValue: T;
    try {
      recoveredContents = fs.readFileSync(this.lastGoodPath, 'utf8');
      recoveredValue = JSON.parse(recoveredContents);
    } catch (backupError) {
      throw new SyntaxError(
        `Failed to parse JSON store ${this.filePath}; no valid last-good snapshot is available`,
        { cause: { primaryError, backupError } },
      );
    }

    const corruptPath = `${this.filePath}.corrupt-${Date.now()}-${randomUUID()}`;
    writeFileAtomically(corruptPath, corruptContents);
    writeFileAtomically(this.filePath, recoveredContents);
    console.error(
      `[json-file-store] Recovered ${this.filePath} from its last-good snapshot; corrupt data preserved at ${corruptPath}`,
    );
    return recoveredValue;
  }
}

function writeFileAtomically(filePath: string, contents: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const mode = readExistingMode(filePath);
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(temporaryPath, 'wx', mode);
    fs.writeFileSync(descriptor, contents, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = null;
    fs.renameSync(temporaryPath, filePath);
    syncDirectory(path.dirname(filePath));
  } catch (error) {
    if (descriptor !== null) {
      fs.closeSync(descriptor);
    }
    if (fs.existsSync(temporaryPath)) {
      fs.unlinkSync(temporaryPath);
    }
    throw error;
  }
}

function readExistingMode(filePath: string): number {
  try {
    return fs.statSync(filePath).mode & 0o777;
  } catch (error: any) {
    if (error?.code !== 'ENOENT') {
      throw error;
    }
    return 0o600;
  }
}

function syncDirectory(directoryPath: string): void {
  // Windows cannot flush a directory handle through Node's fsync. The file is already flushed.
  if (process.platform === 'win32') return;
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(directoryPath, 'r');
    fs.fsyncSync(descriptor);
  } catch (error: any) {
    if (!['EINVAL', 'ENOTSUP', 'EBADF'].includes(error?.code)) {
      throw error;
    }
  } finally {
    if (descriptor !== null) {
      fs.closeSync(descriptor);
    }
  }
}
