import { startTask } from '../tasks/start.mjs';

/** gojo start <work-item> --repos a,b,c: begin a cross-repo task in one command. */
export async function run(opts) {
  startTask(opts);
}
