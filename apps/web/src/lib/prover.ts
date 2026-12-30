import type {
  ProverClient,
  ProverConstants,
  SdkInfo,
  WorkerClientOptions,
} from "parano1d-prover-wasm";

let workerClientPromise: Promise<ProverClient> | null = null;
let workerClientInstance: ProverClient | null = null;

/**
 * Lazily initializes the Parano1d v2.1.0 WASM prover inside a dedicated ES module
 * Web Worker. Keeps proving off the main thread and never persists secrets.
 */
export async function getProverClient(
  options?: WorkerClientOptions,
): Promise<ProverClient> {
  if (workerClientInstance) {
    return workerClientInstance;
  }
  if (!workerClientPromise) {
    workerClientPromise = import("parano1d-prover-wasm")
      .then((mod) => {
        const client = mod.createWorkerClient(options);
        workerClientInstance = client;
        return client;
      })
      .catch((error: unknown) => {
        workerClientPromise = null;
        workerClientInstance = null;
        throw error;
      });
  }
  return workerClientPromise;
}

/**
 * Probes the WASM prover Worker without touching any wallet secret.
 */
export async function getProverInfo(): Promise<SdkInfo> {
  const client = await getProverClient();
  return client.getSdkInfo();
}

/**
 * Reads runtime protocol constants reported by the WASM prover Worker.
 */
export async function getProverConstants(): Promise<ProverConstants> {
  const client = await getProverClient();
  return client.getConstants();
}

/**
 * Sends best-effort state cleanup, terminates the Worker, and resets the singleton.
 */
export function disposeProverWorker(): void {
  if (workerClientInstance) {
    workerClientInstance.dispose();
  }
  workerClientInstance = null;
  workerClientPromise = null;
}
