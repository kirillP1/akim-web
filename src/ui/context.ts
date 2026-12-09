import type { SessionManager } from '../state/session';
import type { Store } from '../state/store';

export interface ServerContext {
    store: Store;
    session: SessionManager;
    notify: (message: string, kind?: 'info' | 'error' | 'success') => void;
}
