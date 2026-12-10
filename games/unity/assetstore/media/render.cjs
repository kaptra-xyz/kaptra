const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch();
  const sizes = { icon:[160,160], card:[420,280], cover:[1950,1300], social:[1200,630], code:[1920,1080], how:[1920,1080] };
  for (const [v,[w,h]] of Object.entries(sizes)) {
    const p = await b.newPage({ viewport:{ width:w, height:h }, deviceScaleFactor:1 });
    await p.goto('file://' + __dirname + '/art.html?v='+v); await p.waitForTimeout(300);
    await p.screenshot({ path: __dirname + '/' + v + '.png' }); await p.close();
  }
  await b.close();
})();
