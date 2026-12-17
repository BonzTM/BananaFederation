// This is the sole process environment reader so tools can load settings without starting the bridge.
export function environment() {
    return process.env;
}
