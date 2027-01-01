// Web Worker: a Mermaid source in, an SVG string out. The sources are written by
// teammates and agents, so they are drawn away from the page: Mermaid 13 needs no DOM,
// this worker's own policy allows no request at all, and the page only ever shows the
// result as an image, where links, scripts and external references do nothing.
import mermaid from 'mermaid';

// The integrator's settings: a diagram's own directives cannot change securityLevel.
mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });

// The page draws the result on its own thread, and nothing can stop that.
const SVG_MAX = 2 * 1024 * 1024;

export async function draw(id, text, dark) {
  const { svg, width, height } = await mermaid.render(id, text, { config: { theme: dark ? 'dark' : 'default' } });
  if (svg.length > SVG_MAX) throw new Error('The drawing is too large to show.');
  return { svg, width, height };
}

if (typeof self !== 'undefined' && typeof document === 'undefined') {
  self.onmessage = async ({ data }) => {
    try { self.postMessage({ id: data.id, ...await draw(`diagram-${data.id}`, data.text, data.dark) }); } catch (error) {
      self.postMessage({ id: data.id, error: String((error && error.message) || error) });
    }
  };
}
