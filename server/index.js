const PORT = process.env.PORT || 3000;

const app = require('./app');
const store = require('./store');

async function start(){
  await store.initStore();
  app.listen(PORT, ()=> console.log('Server listening on', PORT));
}

start().catch(err=>{ console.error(err); process.exit(1); });
