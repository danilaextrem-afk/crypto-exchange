import * as React from 'react';
import * as ReactDOMBase from 'react-dom';
import * as ReactDOMClient from 'react-dom/client';
(globalThis as Record<string, unknown>).React = React;
// createRoot comes from react-dom/client, createPortal (used by the Modal shim) from react-dom.
(globalThis as Record<string, unknown>).ReactDOM = { ...ReactDOMBase, ...ReactDOMClient };
