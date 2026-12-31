// Web Worker: Markdown text in, marked's tokens out. No HTML is ever made: the page
// turns the tokens into React elements (../markdown.jsx). In a worker because the text
// is not trusted: one that takes too long is stopped without freezing the page.
import { Lexer } from 'marked';

export const lex = (text) => [...new Lexer({ gfm: true }).lex(text)];

if (typeof self !== 'undefined' && typeof document === 'undefined') {
  self.onmessage = ({ data }) => {
    try { self.postMessage({ id: data.id, tokens: lex(data.text) }); } catch (error) {
      self.postMessage({ id: data.id, error: String((error && error.message) || error) });
    }
  };
}
