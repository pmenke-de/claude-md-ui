import { createRoot } from 'react-dom/client';
import { App } from './shell/App.tsx';
import './styles/tokens.css';
import './styles/base.css';
import './styles/shell.css';
import './styles/tree.css';
import './styles/editor.css';
import './styles/content.css';
import './styles/sidebar.css';
import './styles/threads.css';

createRoot(document.getElementById('root')!).render(<App />);
