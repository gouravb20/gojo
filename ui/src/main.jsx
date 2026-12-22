import { createRoot } from 'react-dom/client';
import { App } from './app.jsx';
import { forgetCsrf, takeCsrf } from './csrf.js';
import './styles.css';

let storage = null;
try { storage = window.sessionStorage; } catch { /* storage blocked: the token lives for this load only */ }
// before the first render, so no route or history entry ever sees #csrf=
const csrf = takeCsrf(window.location, storage, window.history);

createRoot(document.getElementById('root')).render(<App csrf={csrf} onForgetCsrf={() => forgetCsrf(storage)} />);
