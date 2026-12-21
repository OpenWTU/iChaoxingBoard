import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeImageUrl } from '../chaoxing/images.ts';

test('normalizeImageUrl：保留学习通公网图片并解析协议相对地址', () => {
  assert.equal(normalizeImageUrl('https://p.ananas.chaoxing.com/star3/origin/a.jpg'), 'https://p.ananas.chaoxing.com/star3/origin/a.jpg');
  assert.equal(normalizeImageUrl('//p.ananas.chaoxing.com/star3/origin/a.png'), 'https://p.ananas.chaoxing.com/star3/origin/a.png');
  assert.equal(normalizeImageUrl('https://[2606:4700:4700::1111]/img.png'), 'https://[2606:4700:4700::1111]/img.png');
  assert.match(normalizeImageUrl('star3/origin/rel.jpg') || '', /^https:\/\/mooc1\.chaoxing\.com\//);
  assert.equal(normalizeImageUrl('data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA');
});

test('normalizeImageUrl：拦截 javascript/data 非图片与 SVG', () => {
  assert.equal(normalizeImageUrl('javascript:alert(1)'), null);
  assert.equal(normalizeImageUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(normalizeImageUrl('data:image/svg+xml;base64,AAAA'), null);
  assert.equal(normalizeImageUrl('ftp://p.ananas.chaoxing.com/a.jpg'), null);
});

test('normalizeImageUrl：拦截回环/私网/链路本地及 IPv6 映射绕过', () => {
  const blocked = [
    'http://127.0.0.1/a.jpg', 'http://127.1/a.jpg', 'http://2130706433/a.jpg', 'http://0x7f000001/a.jpg',
    'http://0.0.0.0/a.jpg', 'http://localhost/a.jpg', 'http://foo.localhost/a.jpg',
    'http://10.0.0.1/a.jpg', 'http://172.16.5.4/a.jpg', 'http://192.168.1.1/a.jpg',
    'http://169.254.169.254/latest/meta-data/', 'http://100.64.0.1/a.jpg',
    'http://[::1]/a.jpg', 'http://[::]/a.jpg', 'http://[::ffff:127.0.0.1]/a.jpg',
    'http://[::ffff:7f00:1]/a.jpg', 'http://[fc00::1]/a.jpg', 'http://[fd12:3456::1]/a.jpg',
    'http://[fe80::1]/a.jpg', 'http://[64:ff9b::127.0.0.1]/a.jpg', 'http://[2002:7f00:1::]/a.jpg',
  ];
  for (const url of blocked) assert.equal(normalizeImageUrl(url), null, `应拦截 ${url}`);
});
