// `gojo wiki` and `gojo artifacts` share one implementation (services/outputs).
import { cmdWikiOrArtifacts } from '../services/outputs.mjs';

export const run = (opts) => cmdWikiOrArtifacts('wiki', opts);
export const artifacts = (opts) => cmdWikiOrArtifacts('artifacts', opts);
