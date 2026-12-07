import type { ConvertRequest, ConvertResponse } from './worker';

type Job = Omit<ConvertRequest, 'id'>;

/**
 * Runs conversions in a Web Worker. Only the latest request matters: while one job runs, newer
 * requests replace each other and only the last one is sent when the worker becomes free.
 */
export class ConverterClient {
  private worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  private nextId = 1;
  private busy = false;
  private pending: Job | null = null;

  constructor(private onResult: (res: ConvertResponse) => void) {
    this.worker.onmessage = (ev: MessageEvent<ConvertResponse>) => {
      this.busy = false;
      // Results arrive in request order, so even a superseded one is the newest finished state: show it.
      this.onResult(ev.data);
      if (this.pending) {
        const job = this.pending;
        this.pending = null;
        this.send(job);
      }
    };
    this.worker.onerror = (e) => {
      console.error('converter worker error', e);
      this.busy = false;
    };
  }

  request(job: Job): void {
    if (this.busy) {
      this.pending = job;
      return;
    }
    this.send(job);
  }

  private send(job: Job) {
    const id = this.nextId++;
    this.busy = true;
    this.worker.postMessage({ ...job, id } satisfies ConvertRequest, [job.raster.buffer]);
  }
}
