#!/usr/bin/env node
// The older smoke entry point now uses the metered product path.
const keyIndex=process.argv[2] && !process.argv[2].startsWith('-') ? 2 : -1;
if (keyIndex!==-1) process.argv.splice(keyIndex,0,'--key-file');
await import('./verify-video-product-live.mjs');
