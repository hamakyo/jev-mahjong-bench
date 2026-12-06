import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, writeFile, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import { canonicalJson } from "../mjai/tiles.js";
import type { DecisionRecord, DecisionSample } from "../types.js";

export const CHECKPOINT_RECORDS_FILENAME = "records.jsonl";
export const CHECKPOINT_META_FILENAME = "checkpoint.meta.json";

export interface CheckpointMeta {
  version: 1;
  datasetSha256: string;
  sampleCount: number;
  sampleIdsSha256: string;
  dataset?: string;
  updatedAt: string;
}

export interface SamplesFingerprint {
  datasetSha256: string;
  sampleCount: number;
  sampleIdsSha256: string;
}

export interface LoadedCheckpoint {
  recordsPath: string;
  metaPath: string;
  meta?: CheckpointMeta;
  /** Latest record per (agentId, sampleId) using last-write-wins. */
  recordsByKey: Map<string, DecisionRecord>;
  /** Successful (non-error) latest records per (agentId, sampleId). */
  completedByKey: Map<string, DecisionRecord>;
  /** Count of latest records that ended with an error and will be retried. */
  failedRetryableCount: number;
  /** Count of duplicate (agentId, sampleId) lines superseded by later lines. */
  duplicateCount: number;
  /** Count of corrupted trailing lines safely skipped. */
  ignoredCorruptedTailLines: number;
  /** True when the checkpoint file needs atomic compaction/newline repair before appending. */
  needsRepair: boolean;
  /** Valid parsed records in original file order (excluding ignored trailing corruption). */
  validRecords: DecisionRecord[];
}

export function checkpointKey(agentId: string, sampleId: string): string {
  return `${agentId}\0${sampleId}`;
}

export function isDecisionRecord(value: unknown): value is DecisionRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return typeof raw.agentId === "string"
    && raw.agentId.length > 0
    && typeof raw.sampleId === "string"
    && raw.sampleId.length > 0
    && typeof raw.isLegal === "boolean"
    && typeof raw.latencyMs === "number"
    && Number.isFinite(raw.latencyMs);
}

export function computeSamplesFingerprint(
  samples: readonly DecisionSample[],
  datasetBytes?: Buffer,
): SamplesFingerprint {
  const sampleIdsSha256 = createHash("sha256")
    .update(JSON.stringify(samples.map((sample) => sample.id)), "utf8")
    .digest("hex");
  const datasetSha256 = datasetBytes
    ? createHash("sha256").update(datasetBytes).digest("hex")
    : createHash("sha256").update(canonicalJson(samples), "utf8").digest("hex");
  return {
    datasetSha256,
    sampleCount: samples.length,
    sampleIdsSha256,
  };
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

function parseCheckpointMeta(raw: string, metaPath: string): CheckpointMeta {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Corrupted checkpoint metadata in ${metaPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid checkpoint metadata in ${metaPath}: expected JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.version !== 1
    || typeof obj.datasetSha256 !== "string"
    || typeof obj.sampleIdsSha256 !== "string"
    || typeof obj.sampleCount !== "number"
    || !Number.isInteger(obj.sampleCount)
    || obj.sampleCount < 0
  ) {
    throw new Error(`Invalid checkpoint metadata schema in ${metaPath}`);
  }
  return {
    version: 1,
    datasetSha256: obj.datasetSha256,
    sampleCount: obj.sampleCount,
    sampleIdsSha256: obj.sampleIdsSha256,
    ...(typeof obj.dataset === "string" ? { dataset: obj.dataset } : {}),
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : "",
  };
}

export async function loadCheckpoint(outDir: string): Promise<LoadedCheckpoint> {
  const recordsPath = join(outDir, CHECKPOINT_RECORDS_FILENAME);
  const metaPath = join(outDir, CHECKPOINT_META_FILENAME);

  let meta: CheckpointMeta | undefined;
  try {
    meta = parseCheckpointMeta(await readFile(metaPath, "utf8"), metaPath);
  } catch (error) {
    if (!isEnoent(error)) throw error;
  }

  let raw = "";
  try {
    raw = await readFile(recordsPath, "utf8");
  } catch (error) {
    if (!isEnoent(error)) throw error;
    return {
      recordsPath,
      metaPath,
      ...(meta ? { meta } : {}),
      recordsByKey: new Map(),
      completedByKey: new Map(),
      failedRetryableCount: 0,
      duplicateCount: 0,
      ignoredCorruptedTailLines: 0,
      needsRepair: false,
      validRecords: [],
    };
  }

  const lines = raw.split(/\r?\n/);
  let lastNonEmptyIndex = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i]!.trim().length > 0) {
      lastNonEmptyIndex = i;
      break;
    }
  }

  const recordsByKey = new Map<string, DecisionRecord>();
  const validRecords: DecisionRecord[] = [];
  let duplicateCount = 0;
  let ignoredCorruptedTailLines = 0;
  let needsRepair = raw.length > 0 && !raw.endsWith("\n");

  for (let i = 0; i <= lastNonEmptyIndex; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      if (i === lastNonEmptyIndex) {
        ignoredCorruptedTailLines += 1;
        needsRepair = true;
        break;
      }
      throw new Error(
        `Corrupted checkpoint JSONL at ${recordsPath}:${i + 1}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!isDecisionRecord(parsed)) {
      if (i === lastNonEmptyIndex) {
        ignoredCorruptedTailLines += 1;
        needsRepair = true;
        break;
      }
      throw new Error(`Invalid checkpoint record schema at ${recordsPath}:${i + 1}`);
    }
    validRecords.push(parsed);
    const key = checkpointKey(parsed.agentId, parsed.sampleId);
    if (recordsByKey.has(key)) duplicateCount += 1;
    recordsByKey.set(key, parsed);
  }

  const completedByKey = new Map<string, DecisionRecord>();
  let failedRetryableCount = 0;
  for (const [key, record] of recordsByKey.entries()) {
    if (!record.error) {
      completedByKey.set(key, record);
    } else {
      failedRetryableCount += 1;
    }
  }

  return {
    recordsPath,
    metaPath,
    ...(meta ? { meta } : {}),
    recordsByKey,
    completedByKey,
    failedRetryableCount,
    duplicateCount,
    ignoredCorruptedTailLines,
    needsRepair,
    validRecords,
  };
}

export function validateCheckpointCompatibility(
  loaded: LoadedCheckpoint,
  samples: readonly DecisionSample[],
  agentIds: readonly string[],
  expected: SamplesFingerprint,
): void {
  if (loaded.meta) {
    if (
      loaded.meta.sampleCount !== expected.sampleCount
      || loaded.meta.sampleIdsSha256 !== expected.sampleIdsSha256
      || loaded.meta.datasetSha256 !== expected.datasetSha256
    ) {
      throw new Error(
        `Checkpoint dataset mismatch: checkpoint has ${loaded.meta.sampleCount} samples `
        + `(datasetSha256=${loaded.meta.datasetSha256.slice(0, 12)}), `
        + `but current dataset has ${expected.sampleCount} samples `
        + `(datasetSha256=${expected.datasetSha256.slice(0, 12)}). `
        + `Use a different --out directory or run without --resume.`,
      );
    }
  }

  const sampleById = new Map(samples.map((sample) => [sample.id, sample]));
  const activeAgents = new Set(agentIds);

  for (const record of loaded.recordsByKey.values()) {
    if (!activeAgents.has(record.agentId)) continue;
    const sample = sampleById.get(record.sampleId);
    if (!sample) {
      throw new Error(
        `Checkpoint dataset mismatch: checkpoint contains sampleId "${record.sampleId}" `
        + `for agent "${record.agentId}" which is not present in the current dataset.`,
      );
    }
    if (
      sample.referenceAction !== undefined
      && record.referenceAction !== undefined
      && sample.referenceAction !== record.referenceAction
    ) {
      throw new Error(
        `Checkpoint referenceAction mismatch for agent "${record.agentId}" sample "${record.sampleId}": `
        + `checkpoint has "${record.referenceAction}", dataset has "${sample.referenceAction}".`,
      );
    }
  }
}

export function completedRecordsForAgent(
  loaded: LoadedCheckpoint,
  agentId: string,
): Map<string, DecisionRecord> {
  const bySample = new Map<string, DecisionRecord>();
  for (const record of loaded.completedByKey.values()) {
    if (record.agentId === agentId) bySample.set(record.sampleId, record);
  }
  return bySample;
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const directory = join(filePath, "..");
  const tempPath = join(directory, `.${basename(filePath)}.${randomUUID()}.tmp`);
  await writeFile(tempPath, content, "utf8");
  await rename(tempPath, filePath);
}

export class CheckpointWriter {
  readonly recordsPath: string;
  readonly metaPath: string;
  private handle: FileHandle | undefined;
  private writeChain: Promise<void> = Promise.resolve();

  private constructor(recordsPath: string, metaPath: string, handle: FileHandle) {
    this.recordsPath = recordsPath;
    this.metaPath = metaPath;
    this.handle = handle;
  }

  static async open(
    outDir: string,
    options: { resume: boolean; meta: CheckpointMeta; loaded?: LoadedCheckpoint },
  ): Promise<CheckpointWriter> {
    await mkdir(outDir, { recursive: true });
    const recordsPath = join(outDir, CHECKPOINT_RECORDS_FILENAME);
    const metaPath = join(outDir, CHECKPOINT_META_FILENAME);

    await atomicWriteFile(metaPath, `${JSON.stringify(options.meta, null, 2)}\n`);

    if (!options.resume) {
      await atomicWriteFile(recordsPath, "");
    } else if (options.loaded?.needsRepair) {
      const cleanContent = options.loaded.validRecords
        .map((record) => `${JSON.stringify(record)}\n`)
        .join("");
      await atomicWriteFile(recordsPath, cleanContent);
    }

    const handle = await open(recordsPath, "a");
    return new CheckpointWriter(recordsPath, metaPath, handle);
  }

  append(record: DecisionRecord): Promise<void> {
    const line = `${JSON.stringify(record)}\n`;
    const next = this.writeChain.then(async () => {
      if (!this.handle) throw new Error("CheckpointWriter is closed");
      await this.handle.write(line, null, "utf8");
    });
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  async close(): Promise<void> {
    await this.writeChain;
    const handle = this.handle;
    this.handle = undefined;
    await handle?.close();
  }
}
