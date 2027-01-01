// The Docs view's Web Workers (workers/*.js), started when first needed. Each does one
// job at a time; one that does not answer in time is ended, and the next job starts a new one.
// A job nobody waits for any more when its turn comes (`wanted()` is false) is left out.
const TIMEOUT_MS = 15000;
const lanes = {};

export function askWorker(name, message, wanted = () => true) {
  const lane = lanes[name] || (lanes[name] = { worker: null, last: Promise.resolve(), id: 0 });
  const run = () => new Promise((resolve, reject) => {
    if (!wanted()) { reject(new Error('It is not needed any more.')); return; }
    const id = lane.id += 1;
    // WORKER_URLS is a constant of the build (ui/build.mjs): the hashed file names
    if (!lane.worker) lane.worker = new Worker(WORKER_URLS[name]);
    const { worker } = lane;
    const end = (error) => {
      worker.terminate();
      lane.worker = null;
      reject(error);
    };
    const timer = setTimeout(() => end(new Error('It took too long and was stopped.')), TIMEOUT_MS);
    worker.onerror = () => { clearTimeout(timer); end(new Error('The browser could not run it.')); };
    worker.onmessage = ({ data }) => {
      if (!data || data.id !== id) return;
      clearTimeout(timer);
      if (data.error) reject(new Error(data.error)); else resolve(data);
    };
    worker.postMessage({ ...message, id });
  });
  const result = lane.last.then(run);
  lane.last = result.catch(() => {});
  return result;
}
