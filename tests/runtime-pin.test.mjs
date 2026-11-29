import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {ROOT,configModule} from './helpers.mjs';

test('runtime identity, package lock, installed package and image pin agree', async () => {
    const {RUNTIME_VERSION}=await configModule();
    const manifest=JSON.parse(await readFile(join(ROOT,'package.json'),'utf8'));
    const lock=JSON.parse(await readFile(join(ROOT,'package-lock.json'),'utf8'));
    const runtime=JSON.parse(await readFile(join(ROOT,'runtime-lock.json'),'utf8'));
    const installed=JSON.parse(await readFile(join(ROOT,'node_modules/@pairlobby/local-server/package.json'),'utf8'));
    assert.equal(manifest.dependencies['@pairlobby/local-server'],RUNTIME_VERSION);
    assert.equal(installed.version,RUNTIME_VERSION);
    assert.equal(runtime.node.version,RUNTIME_VERSION);
    assert.equal(runtime.node.integrity,lock.packages['node_modules/@pairlobby/local-server'].integrity);
    assert.equal(runtime.node.observedDescription.protocol,1);
    assert.equal(runtime.node.observedDescription.version,RUNTIME_VERSION);
    assert.ok((await readFile(join(ROOT,'packaging/container/Dockerfile'),'utf8')).includes(runtime.node.baseImage));
});
