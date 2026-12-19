import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.STUDY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'study-http-cache-'));
const { ChaoxingClient, clearHttpResponseCache, httpResponseCacheSize } = await import('../chaoxing/client.ts');

function mockFetchOnce(counter: { n: number }, body = '{"channelList":[]}') {
  return async () => {
    counter.n++;
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
}

test('只读 GET 缓存：同一接口第二次命中缓存，不再发请求', async () => {
  clearHttpResponseCache();
  const client = new ChaoxingClient({ cookies: { _uid: 'u1', UID: 'u1' }, minIntervalMs: 1 });
  const counter = { n: 0 };
  const original = globalThis.fetch;
  globalThis.fetch = mockFetchOnce(counter) as any;
  try {
    const url = 'https://mooc1-api.chaoxing.com/mycourse/backclazzdata?view=json&rss=1';
    await client.request(url, { allowRedirect: false });
    await client.request(url, { allowRedirect: false });
    assert.equal(counter.n, 1, 'second call should be served from cache');
    assert.ok(httpResponseCacheSize() >= 1);
    // bypass 强制重新请求
    await client.request(url, { allowRedirect: false, cache: 'bypass' });
    assert.equal(counter.n, 2);
    // refresh 绕过读取但重新写入：再调用一次 default 命中缓存
    await client.request(url, { allowRedirect: false, cache: 'refresh' });
    await client.request(url, { allowRedirect: false });
    assert.equal(counter.n, 3);
  } finally {
    globalThis.fetch = original;
    clearHttpResponseCache();
  }
});

test('时间戳参数不参与缓存键；有副作用的进度上报永不缓存', async () => {
  clearHttpResponseCache();
  const client = new ChaoxingClient({ cookies: { _uid: 'u2', UID: 'u2' }, minIntervalMs: 1 });
  const counter = { n: 0 };
  const original = globalThis.fetch;
  globalThis.fetch = mockFetchOnce(counter, '{"result":1,"data":{}}') as any;
  try {
    await client.request('https://kb.chaoxing.com/curriculum/getMyLessons?week=1&curTime=111');
    await client.request('https://kb.chaoxing.com/curriculum/getMyLessons?week=1&curTime=222');
    assert.equal(counter.n, 1, 'curTime should be stripped from cache key');
  } finally {
    globalThis.fetch = original;
  }

  const counter2 = { n: 0 };
  globalThis.fetch = mockFetchOnce(counter2, '{"isPassed":false}') as any;
  try {
    const logUrl = 'https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/cpi/dtoken?clazzId=1&playingTime=60&duration=100&objectId=o';
    await client.request(logUrl);
    await client.request(logUrl);
    assert.equal(counter2.n, 2, 'multimedia/log must never be cached');
  } finally {
    globalThis.fetch = original;
    clearHttpResponseCache();
  }
});

test('测试/验证码流程（minIntervalMs=0）默认不使用缓存', async () => {
  clearHttpResponseCache();
  const client = new ChaoxingClient({ cookies: { _uid: 'u3', UID: 'u3' }, minIntervalMs: 0 });
  const counter = { n: 0 };
  const original = globalThis.fetch;
  globalThis.fetch = mockFetchOnce(counter) as any;
  try {
    const url = 'https://mooc1-api.chaoxing.com/mycourse/backclazzdata?view=json&rss=1';
    await client.request(url, { allowRedirect: false });
    await client.request(url, { allowRedirect: false });
    assert.equal(counter.n, 2);
    assert.equal(httpResponseCacheSize(), 0);
  } finally {
    globalThis.fetch = original;
    clearHttpResponseCache();
  }
});
