// `gojo sync`: the sync implementation lives in services/sync. Only this
// top-level command offers the official Claude plugin; init/new call the
// service internally and must keep their own prompt flow.
import { syncDomain } from '../services/sync.mjs';
export function run(opts) { return syncDomain({ ...opts, offerPlugin: true }); }
