import { createRoot } from 'react-dom/client';
import ReaderApp from './ReaderApp';
import { installReaderApi } from './store';
import './reader.css';

installReaderApi();

const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('#root 挂载点缺失');
// .reader-root 为阅谱页提供独立的字体与配色作用域，不影响时钟谱台入口。
createRoot(rootEl).render(
  <div className="reader-root">
    <ReaderApp />
  </div>,
);
