const fs = require('fs');
const path = require('path');

const out = path.join(__dirname, '..', 'data.csv');
const total = 100000;
const base = [
  'iphone', 'iphone 15', 'iphone case', 'iphone charger', 'ipad', 'macbook', 'macbook pro',
  'java tutorial', 'javascript tutorial', 'nodejs guide', 'react hooks', 'redux', 'netflix', 'nfl'
];

function rndChoice(arr) { return arr[Math.floor(Math.random()*arr.length)]; }

const stream = fs.createWriteStream(out, { flags: 'w' });
stream.write('query,count,last_searched_at\n');
for (let i=0;i<total;i++){
  // with some duplication
  let q;
  if (Math.random() < 0.7) q = rndChoice(base);
  else q = base[Math.floor(Math.random()*base.length)] + ' ' + Math.floor(Math.random()*500);
  const count = Math.floor(Math.exp(Math.random()*6));
  const ts = new Date(Date.now() - Math.floor(Math.random()*1000*60*60*24*30)).toISOString();
  stream.write(`${q.replace(/,/g,' ' )},${count},${ts}\n`);
}
stream.end(()=>console.log('generated', out));
