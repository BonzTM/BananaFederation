import assert from 'node:assert/strict';
import Module from 'node:module';
import { type TestContext } from 'node:test';
import { createRecordingLogger } from './fakes';

const loadModule = Module.createRequire(__filename);

// The CommonJS entry points construct their own clients and read configuration
// on import. Substitute those boundaries before loading a fresh entry point.
export function modules(t: TestContext) {
    const previous = { ...require.cache };
    t.after(() => {
        for (const id of Object.keys(require.cache)) {
            if (!Object.hasOwnProperty.call(previous, id))
                delete require.cache[id];
        }
        Object.assign(require.cache, previous);
    });
    function isolate(name: string) {
        const id = require.resolve(name);
        delete require.cache[id];
        return id;
    }
    function replace(name: string, exports: unknown) {
        const id = isolate(name);
        const mod = new Module(id);
        mod.exports = exports;
        mod.loaded = true;
        require.cache[id] = mod;
    }
    function load(name: string) {
        const id = isolate(name);
        return loadModule(id);
    }
    const logger = { ...createRecordingLogger(), debug: () => {} };
    replace('../../src/core/logger/logger', logger);
    return { replace, load, logger };
}

type Listener = (...args: unknown[]) => unknown;
export class Gateway {
    readonly user = { id: 'self', tag: 'bridge' };
    readonly registrations: string[] = [];
    private listeners = new Map<string, Listener>();
    token?: string;
    constructor(readonly options: unknown) {}
    on(name: string, fn: Listener) {
        this.registrations.push('on ' + name);
        this.listeners.set(name, fn);
        return this;
    }
    once(name: string, fn: Listener) {
        this.registrations.push('once ' + name);
        this.listeners.set(name, (...args) => {
            this.listeners.delete(name);
            return fn(...args);
        });
        return this;
    }
    async login(token: string) {
        this.token = token;
    }
    async send(name: string, ...args: unknown[]) {
        const listener = this.listeners.get(name);
        assert.ok(listener, name);
        await listener(...args);
    }
}

export function recorder<T>(result: T) {
    const calls: unknown[][] = [];
    let failure: Error | undefined;
    const record = async (...args: unknown[]) => {
        calls.push(args);
        const err = failure;
        failure = undefined;
        if (err) throw err;
        return result;
    };
    return Object.assign(record, {
        calls,
        fail: () => {
            failure = new Error('fixture failure');
        },
    });
}
