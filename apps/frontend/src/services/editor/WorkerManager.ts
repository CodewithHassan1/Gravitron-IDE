export class WorkerManagerImpl {
  private initialized = false;
  private workerPromises: Map<string, Promise<any>> = new Map();

  initialize(_monaco?: any) {
    if (this.initialized) return;

    // Configure MonacoEnvironment with webpack 5 bundled workers so TypeScript/JavaScript
    // semantic validation works in both Next.js dev and packaged Electron (app://) with zero CDN.
    if (typeof window !== 'undefined') {
      (window as any).MonacoEnvironment = {
        getWorker(_moduleId: string, label: string): Worker {
          if (label === 'json') {
            return new Worker(
              new URL('monaco-editor/esm/vs/language/json/json.worker.js', import.meta.url)
            );
          }
          if (label === 'css' || label === 'scss' || label === 'less') {
            return new Worker(
              new URL('monaco-editor/esm/vs/language/css/css.worker.js', import.meta.url)
            );
          }
          if (label === 'html' || label === 'handlebars' || label === 'razor') {
            return new Worker(
              new URL('monaco-editor/esm/vs/language/html/html.worker.js', import.meta.url)
            );
          }
          if (label === 'typescript' || label === 'javascript') {
            return new Worker(
              new URL('monaco-editor/esm/vs/language/typescript/ts.worker.js', import.meta.url)
            );
          }
          return new Worker(
            new URL('monaco-editor/esm/vs/editor/editor.worker.js', import.meta.url)
          );
        },
      };
    }

    this.initialized = true;
  }

  // Support lazy loading of future custom language workers
  getWorker(label: string, url: string): Promise<any> {
    if (this.workerPromises.has(label)) {
      return this.workerPromises.get(label)!;
    }

    const promise = new Promise((resolve, reject) => {
      try {
        const worker = new Worker(url);
        resolve(worker);
      } catch (err) {
        reject(err);
      }
    });

    this.workerPromises.set(label, promise);
    return promise;
  }

  dispose() {
    // We intentionally don't terminate standard Monaco workers to allow reuse,
    // but custom workers could be terminated here if needed.
    this.workerPromises.clear();
  }
}

export const WorkerManager = new WorkerManagerImpl();
