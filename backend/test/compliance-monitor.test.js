import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOfficialComplianceContent } from '../src/lib/compliance-monitor.js';

test('normalizes visible publication text and removes volatile page chrome', () => {
  const html = `<!doctype html><html><head><style>.x{color:red}</style><script>dynamicToken()</script></head><body>
    <header>Portal header</header><nav>Home | About</nav><main><h1>Income Tax Act</h1>
    <p>Rate&nbsp;notice &amp; effective date: 2083-04-01</p><p>Official&nbsp; publication</p></main>
    <footer>Copyright footer</footer></body></html>`;
  const result = normalizeOfficialComplianceContent(html);
  assert.equal(result, 'Income Tax Act Rate notice & effective date: 2083-04-01 Official publication');
  assert.doesNotMatch(result, /dynamicToken|Portal header|Copyright footer|Home/);
});

test('handles numeric entities and strips invisible characters', () => {
  assert.equal(normalizeOfficialComplianceContent('<p>Tax &#x26; SSF &#160; rules</p>'), 'Tax & SSF rules');
});

test('bounds normalized content length', () => {
  assert.equal(normalizeOfficialComplianceContent(`<p>${'a'.repeat(210000)}</p>`).length, 200000);
});
