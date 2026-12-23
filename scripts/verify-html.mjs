import { JSDOM } from 'jsdom';
import { readFileSync, existsSync } from 'node:fs';
const paths = [...readFileSync('dist/sitemap.xml', 'utf8').matchAll(/<loc>(.*?)<\/loc>/g)].map(m => new URL(m[1]).pathname).concat('/thank-you');
for (const path of paths) {
  const html = readFileSync(`dist${path === '/' ? '' : path}/index.html`, 'utf8');
  const d = new JSDOM(html).window.document;
  if (process.env.VERCEL_ENV === 'production') {
    if (!d.querySelector('script[src*="app.termly.io/resource-blocker/"]') ||
        !html.includes('www.googletagmanager.com/gtm.js') || html.includes('www.googletagmanager.com/ns.html') ||
        !html.includes('getConsentState') || !html.includes('ghMeasurementOff')) {
      throw Error(`Missing production consent or tag manager on ${path}`);
    }
  } else if (/googletagmanager\.com|google-analytics\.com|app\.termly\.io\/resource-blocker|connect\.facebook\.net/i.test(html)) {
    throw Error(`Production measurement found on a test page: ${path}`);
  }
  const canonical = d.querySelectorAll('link[rel=canonical]');
  if (d.querySelectorAll('title').length !== 1 || canonical.length !== 1 || canonical[0].href !== `https://www.gatehousehomecleaning.com${path}` || d.querySelectorAll('h1').length !== 1) throw Error(`Metadata mismatch: ${path}`);
  if (!d.querySelector('#root')?.textContent.trim()) throw Error(`Empty crawler content: ${path}`);
  for (const img of d.querySelectorAll('img[src^="/assets/"]')) if (!existsSync(`dist${img.getAttribute('src')}`)) throw Error(`Missing image: ${img.src}`);
  for (const schema of d.querySelectorAll('script[type="application/ld+json"]')) JSON.parse(schema.textContent);
  if (path === '/thank-you' && !d.querySelector('meta[name=robots]')?.content.includes('noindex')) throw Error('Receipt must not be indexed');
}
console.log(`${paths.length} pages: metadata, textual content, assets, structured data and noindex verified.`);

const privateHtml = new JSDOM(readFileSync('dist/cabinet.html', 'utf8')).window.document;
const privateScripts = [...privateHtml.querySelectorAll('script')];
if (!privateScripts.length || privateScripts.some(s => !s.getAttribute('src')?.startsWith('/assets/')) ||
    privateHtml.querySelector('iframe') || !privateHtml.querySelector('meta[name=robots]')?.content.includes('noindex')) {
  throw Error('Private portals must boot from local assets without tracking scripts');
}
const config = JSON.parse(readFileSync('vercel.json', 'utf8'));
for (const route of ['/v','/visit','/save-card','/report','/cleaner','/owner']) {
  if (!config.rewrites.some(r => r.source === route && r.destination === '/cabinet.html')) throw Error('Missing private shell for ' + route);
}
