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
    private listeners = new Map<string, Set<Listener>>();
    token?: string;
    constructor(readonly options: unknown) {}
    on(name: string, fn: Listener) {
        this.registrations.push('on ' + name);
        const listeners = this.listeners.get(name) ?? new Set<Listener>();
        listeners.add(fn);
        this.listeners.set(name, listeners);
        return this;
    }
    off(name: string, fn: Listener) {
        this.listeners.get(name)?.delete(fn);
        return this;
    }
    once(name: string, fn: Listener) {
        this.registrations.push('once ' + name);
        const once = (...args: unknown[]) => {
            this.off(name, once);
            return fn(...args);
        };
        this.listeners.set(name, new Set([once]));
        return this;
    }
    async login(token: string) {
        this.token = token;
    }
    async send(name: string, ...args: unknown[]) {
        const listeners = this.listeners.get(name);
        assert.ok(listeners?.size, name);
        await Promise.all([...listeners].map((listener) => listener(...args)));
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
