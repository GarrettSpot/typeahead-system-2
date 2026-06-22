// main script handles input inside DOMContentLoaded

function debounce(fn, ms){ let t; return (...a)=>{ clearTimeout(t); t = setTimeout(()=>fn(...a), ms); } }

const api = location.origin;

async function suggest(q){
    const res = await fetch(`${api}/suggest?q=${encodeURIComponent(q)}`);
    return res.json();
}

document.addEventListener('DOMContentLoaded', ()=>{
    const input = document.getElementById('q');
    const suggestions = document.getElementById('suggestions');
    const searchBtn = document.getElementById('searchBtn');
    const status = document.getElementById('status');

    const render = (list)=>{
        suggestions.innerHTML = '';
        const ul = document.createElement('ul');
        ul.className = 'suggestions-list';
        list.forEach(item=>{
            const li = document.createElement('li');
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'sugg';
            btn.textContent = item.query + ' ('+Math.round(item.score)+')';
            btn.addEventListener('click', ()=>{
                input.value = item.query;
                suggestions.innerHTML = '';
                input.focus();
            });
            li.appendChild(btn);
            ul.appendChild(li);
        });
        suggestions.appendChild(ul);
    }

    const doSuggest = debounce(async ()=>{
        const q = input.value.trim(); if (!q) { suggestions.innerHTML=''; return; }
        try{
            const list = await suggest(q);
            render(list);
        }catch(err){ suggestions.innerHTML = '<div class="err">Error</div>'; }
    }, 300);

    input.addEventListener('input', doSuggest);
    input.addEventListener('keydown', (e)=>{
        if (e.key === 'Enter') doSearch(input.value);
    });

    async function doSearch(q){
        const query = q.trim();
        if (!query) {
            status.textContent = 'Enter a query first.';
            return;
        }

        try {
            const res = await fetch(`${api}/search`, { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({query}) });
            if (res.ok) {
                status.textContent = 'searched';
            } else {
                status.textContent = 'Search failed';
            }
        } catch (err) {
            status.textContent = 'Search failed';
        }

        
    }

    searchBtn.addEventListener('click', ()=> doSearch(input.value));

    

    // --- Batch writes UI/runner ---
    const batchCountSelect = document.getElementById('batch-count');
    const batchCountCustom = document.getElementById('batch-count-custom');
    const batchConcurrency = document.getElementById('batch-concurrency');
    const batchStart = document.getElementById('batch-start');
    const batchStatus = document.getElementById('batch-status');

    function updateBatchStatus(text){ batchStatus.textContent = text; }

    async function postSearch(query){
        return fetch(`${api}/search`, { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({query}) });
    }

    async function runBatchWrites(query, total, concurrency, onProgress){
        let idx = 0, inFlight = 0, completed = 0, errors = 0;
        console.log(`[Batch] Starting: query="${query}", total=${total}, concurrency=${concurrency}`);
        return new Promise(resolve=>{
            function next(){
                while(inFlight < concurrency && idx < total){
                    inFlight++; const cur = idx++;
                    console.log(`[Batch] Queuing request ${cur + 1}/${total}, inFlight=${inFlight}`);
                    postSearch(query)
                      .then(res => { 
                        if(!res.ok) { 
                          errors++; 
                          console.log(`[Batch] Request error, status=${res.status}`);
                        }
                      })
                      .catch((err)=> {
                        errors++;
                        console.log(`[Batch] Request failed:`, err);
                      })
                      .finally(()=>{
                        inFlight--; completed++;
                        console.log(`[Batch] Completed ${completed}/${total}, inFlight=${inFlight}, errors=${errors}`);
                        if(onProgress) onProgress(completed, total, errors);
                        if(completed === total) {
                          console.log(`[Batch] All done! Total completed=${completed}, errors=${errors}`);
                          resolve({completed, errors});
                        } else next();
                      });
                }
            }
            next();
        });
    }

    batchCountSelect.addEventListener('change', e=>{
        const show = e.target.value === 'custom';
        batchCountCustom.style.display = show ? 'inline-block' : 'none';
    });

    batchStart.addEventListener('click', async ()=>{
        const q = (input && input.value && input.value.trim()) ? input.value.trim() : 'test';
        let count = batchCountSelect.value === 'custom' ? Number(batchCountCustom.value) : Number(batchCountSelect.value);
        const concurrency = Number(batchConcurrency.value) || 100;
        if(!count || count <= 0){ updateBatchStatus('Invalid count'); return; }
        updateBatchStatus(`Starting ${count} writes (concurrency ${concurrency})...`);
        const start = Date.now();
        const res = await runBatchWrites(q, count, concurrency, (done, total, errs)=>{
            updateBatchStatus(`Progress: ${done}/${total} — errors: ${errs}`);
        });
        const ms = Date.now() - start;
        updateBatchStatus(`Done: ${res.completed} writes, errors ${res.errors}, time ${ms}ms`);
        
    });
});

// stray listeners removed; all interactions handled in DOMContentLoaded above