import test from 'node:test';
import assert from 'node:assert/strict';
import { CookieJar } from '../chaoxing/cookieJar.ts';

function mkRes(cookies: string[]): Response {
  return { headers: { getSetCookie: () => cookies } } as unknown as Response;
}

test('CookieJar：主机隔离 Cookie 可持久化恢复，并按目标主机导出扁平对象', () => {
  const jar = new CookieJar('UID=10086; uf=token_abc');
  jar.addFromResponse(mkRes(['JSESSIONID=api_sess; Path=/', 'route=api_route; Path=/']), 'https://passport2-api.chaoxing.com/v11/loginregister');
  jar.addFromResponse(mkRes(['JSESSIONID=web_sess; Path=/', 'route=web_route; Path=/']), 'https://mooc1.chaoxing.com/visit/courses');

  const shared = JSON.parse(JSON.stringify(jar.toJSON())) as Record<string, string>;
  const snapshot = JSON.parse(JSON.stringify(jar.hostSnapshot())) as Record<string, Record<string, string>>;

  const restored = new CookieJar(shared);
  restored.setHostSnapshot(snapshot);
  const apiHeader = restored.headerFor('https://passport2-api.chaoxing.com/api/test');
  const webHeader = restored.headerFor('https://mooc1.chaoxing.com/mooc-ans/knowledge/cards');
  assert.match(apiHeader, /UID=10086/);
  assert.match(apiHeader, /JSESSIONID=api_sess/);
  assert.match(apiHeader, /route=api_route/);
  assert.doesNotMatch(webHeader, /api_sess/);
  assert.match(webHeader, /JSESSIONID=web_sess/);
  assert.match(webHeader, /route=web_route/);

  const webFlat = restored.toJSONForHost('https://mooc1.chaoxing.com/');
  assert.equal(webFlat.UID, '10086');
  assert.equal(webFlat.JSESSIONID, 'web_sess');
  assert.equal(webFlat.route, 'web_route');

  const otherHost = restored.headerFor('https://mooc2-ans.chaoxing.com/x');
  assert.match(otherHost, /UID=10086/);
  assert.doesNotMatch(otherHost, /JSESSIONID=/);

  assert.deepEqual(restored.hostCookieEntries().sort((a, b) => `${a.host}:${a.name}`.localeCompare(`${b.host}:${b.name}`)).map((c) => `${c.host}|${c.name}|${c.value}`), [
    'mooc1.chaoxing.com|JSESSIONID|web_sess',
    'mooc1.chaoxing.com|route|web_route',
    'passport2-api.chaoxing.com|JSESSIONID|api_sess',
    'passport2-api.chaoxing.com|route|api_route',
  ]);
});

test('CookieJar：旧的扁平 Cookie 归档（无 host 快照）仍可正常发送', () => {
  const jar = new CookieJar({ UID: '1', JSESSIONID: 'legacy' });
  const header = jar.headerFor('https://mooc1.chaoxing.com/x');
  assert.match(header, /UID=1/);
  assert.match(header, /JSESSIONID=legacy/);
  assert.deepEqual(jar.hostSnapshot(), {});
});
