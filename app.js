const DB_NAME='badminton-training-db', DB_VERSION=1, STORE='records';
const SYNC_EXEC_URL='https://script.google.com/macros/s/AKfycbwi4GIckQ2ZmeMlUu54b9ZmqYOUln-ADMRs7hTs54ILgCNGOg73iiB7DAOFL4w4PPVabQ/exec';
const SYNC_CHANNEL='badminton-training-sync';
const DEFAULT_TOPICS=['Техника','Перемещения','Игра у сетки','Атака и защита','Подача и приём','Тактика','Физическая подготовка','Коньки'];
const WORKOUT_CATEGORIES=['Бадминтон','Растяжка','Физическая подготовка','Коньки'];
let activeHistoryCategory='all', historyStatsMode='week';
let db, exercises=[], plans=[], topics=[...DEFAULT_TOPICS], workoutHistory=[], currentPlan=[], selectedDetail=null, pendingImages=[], existingImageUrls=[], activeWorkoutLogPlan=null, activeWorkoutLogRecordId=null;
let selectionMode=false, lightboxImages=[], lightboxIndex=0;
const selectedExerciseIds=new Set();
let syncToken='', syncMeta={revision:0,dirty:false,lastSyncedAt:null}, syncBridgeReady=false, syncInProgress=false, syncTimer=null, applyingCloudData=false, syncErrorMessage='';
const $=id=>document.getElementById(id);
const uid=()=>`${Date.now()}-${Math.random().toString(16).slice(2)}`;
const parseList=s=>s.split(',').map(x=>x.trim()).filter(Boolean);
function openDB(){return new Promise((resolve,reject)=>{const req=indexedDB.open(DB_NAME,DB_VERSION);req.onupgradeneeded=()=>{const d=req.result;if(!d.objectStoreNames.contains(STORE))d.createObjectStore(STORE,{keyPath:'key'});};req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});}
function getRecord(key){return new Promise((resolve,reject)=>{const r=db.transaction(STORE).objectStore(STORE).get(key);r.onsuccess=()=>resolve(r.result?.value);r.onerror=()=>reject(r.error);});}
function putRecord(key,value){return new Promise((resolve,reject)=>{const tx=db.transaction(STORE,'readwrite');tx.objectStore(STORE).put({key,value});tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});}
function delRecord(key){return new Promise((resolve,reject)=>{const tx=db.transaction(STORE,'readwrite');tx.objectStore(STORE).delete(key);tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});}
async function loadAll(){
  exercises=await getRecord('exercises')||[];
  plans=await getRecord('plans')||[];
  workoutHistory=await getRecord('workoutHistory')||[];
  const savedTopics=await getRecord('topics');
  let migrated=!Array.isArray(savedTopics)||!savedTopics.includes('Коньки');
  topics=Array.isArray(savedTopics)?[...new Set([...savedTopics,'Коньки'])]:collectLegacyTopics(exercises);
  exercises.forEach(e=>{const values=getExerciseTopics(e);if(!Array.isArray(e.topics)||JSON.stringify(e.topics)!==JSON.stringify(values))migrated=true;e.topics=values;e.topic=values[0]||'';});
  plans.forEach(p=>{const category=getWorkoutCategory(p.category,p.items||[]);if(p.category!==category)migrated=true;p.category=category;});
  workoutHistory.forEach(r=>{const category=getWorkoutCategory(r.category,r.items||[]);if(r.category!==category)migrated=true;r.category=category;});
  syncMeta=await getRecord('syncMeta')||{revision:0,dirty:false,lastSyncedAt:null};
  // Repair malformed field headings left by earlier Markdown imports.
  // Do this for both the library and exercise snapshots inside saved plans.
  let repaired=cleanMarkdownFieldArtifacts(exercises);
  for(const plan of plans){
    if(Array.isArray(plan.items)) repaired=cleanMarkdownFieldArtifacts(plan.items)||repaired;
  }
  for(const entry of workoutHistory){
    if(Array.isArray(entry.items)) repaired=cleanMarkdownFieldArtifacts(entry.items.map(item=>item.exerciseSnapshot).filter(Boolean))||repaired;
  }
  if(repaired||migrated){
    await putRecord('exercises',exercises);
    await putRecord('plans',plans);
    await putRecord('workoutHistory',workoutHistory);
    await putRecord('topics',topics);
    syncMeta={...syncMeta,dirty:true,localUpdatedAt:new Date().toISOString()};
    await putRecord('syncMeta',syncMeta);
  }
  fillTopics();
  renderAll();
}
function decodePossibleMarkdownArtifact(value){
  return String(value??'')
    .replace(/&#x20;|&#32;|&nbsp;/gi,' ')
    .replace(/\\\*/g,'*')
    .replace(/&#x2a;|&#42;|&ast;/gi,'*')
    .trim();
}
function getAccidentalFieldHeading(value){
  const text=decodePossibleMarkdownArtifact(value);
  const match=text.match(/^\*\*\s*(Основная тема|Дополнительные теги|Область применения|Виды ударов|Видео)\s*:\s*\*\*\s*(.*)$/i);
  return match?{label:match[1].toLocaleLowerCase('ru'),value:match[2].trim()}:null;
}
function asStoredList(value){
  if(Array.isArray(value))return value.map(item=>String(item??'').trim()).filter(Boolean);
  if(value===null||value===undefined||value==='')return [];
  return String(value).split(/[,;；、]/).map(item=>item.trim()).filter(Boolean);
}
function appendUniqueFieldValues(target,values){
  for(const value of values){
    const item=String(value??'').trim();
    if(item&&!target.some(existing=>String(existing).toLocaleLowerCase('ru')===item.toLocaleLowerCase('ru')))target.push(item);
  }
}
function expandLegacyBilingualShot(value){
  const text=String(value??'').trim();
  const match=text.match(/^(.+?)\s+\(([A-Za-z][A-Za-z -]*)\)$/);
  if(!match)return [text];
  let russian=match[1].trim();
  if(russian.toLocaleLowerCase('ru')==='укороченный')russian='Укороченный удар';
  return [russian,match[2].trim()];
}
function cleanMarkdownFieldArtifacts(items=exercises){
  // The older parser used \s* after a field label. For an empty value that
  // could consume the newline and put the next field heading into this field.
  // Repair those records, including copies embedded in saved plans.
  const destination={
    'дополнительные теги':'tags',
    'область применения':'zones',
    'виды ударов':'shots'
  };
  let changed=false;
  for(const exercise of items||[]){
    if(!exercise||typeof exercise!=='object')continue;
    const fields={};
    for(const field of ['tags','zones','shots']){
      const normalized=asStoredList(exercise[field]);
      if(!Array.isArray(exercise[field])||JSON.stringify(normalized)!==JSON.stringify(exercise[field]))changed=true;
      fields[field]=[];
    }
    const misplaced=[];
    // First keep all values that already belong to their own fields.
    for(const field of ['tags','zones','shots']){
      for(const rawValue of asStoredList(exercise[field])){
        const artifact=getAccidentalFieldHeading(rawValue);
        if(artifact){misplaced.push(artifact);changed=true;}
        else{
          const decoded=decodePossibleMarkdownArtifact(rawValue);
          appendUniqueFieldValues(fields[field],field==='shots'?expandLegacyBilingualShot(decoded):[decoded]);
        }
      }
    }
    // Only recover text from a misplaced heading if its correct field is empty.
    // Correct values are collected first, so this cannot create duplicates.
    for(const artifact of misplaced){
      const targetField=destination[artifact.label];
      if(targetField&&artifact.value&&!fields[targetField].length){
        appendUniqueFieldValues(fields[targetField],artifact.value.split(/[,;；、]/).map(x=>x.trim()).filter(Boolean));
      }
    }
    for(const field of ['tags','zones','shots']){
      if(JSON.stringify(exercise[field]??[])!==JSON.stringify(fields[field])){
        exercise[field]=fields[field];
        changed=true;
      }
    }
  }
  return changed;
}
async function persist(){
  await putRecord('exercises',exercises);
  await putRecord('plans',plans);
  await putRecord('topics',topics);
  await putRecord('workoutHistory',workoutHistory);
  if(!applyingCloudData){
    syncMeta={...syncMeta,dirty:true,localUpdatedAt:new Date().toISOString()};
    await putRecord('syncMeta',syncMeta);
  }
  renderAll();
  if(!applyingCloudData) scheduleAutoSync();
}
function toast(msg){const el=$('toast');el.textContent=msg;el.classList.add('show');setTimeout(()=>el.classList.remove('show'),2300);}
function switchTab(name){document.querySelectorAll('.panel').forEach(p=>p.classList.toggle('active',p.id===name));document.querySelectorAll('.tab').forEach(b=>b.classList.toggle('active',b.dataset.tab===name));}
document.querySelectorAll('.tab').forEach(b=>b.addEventListener('click',()=>switchTab(b.dataset.tab)));
function getExerciseTopics(item){
  const values=Array.isArray(item?.topics)?item.topics.map(x=>String(x||'').trim()).filter(Boolean):[];
  const legacy=String(item?.topic||'').split(',').map(x=>x.trim()).filter(Boolean);
  legacy.reverse().forEach(topic=>{if(!values.some(x=>x.toLocaleLowerCase('ru')===topic.toLocaleLowerCase('ru')))values.unshift(topic);});
  return [...new Set(values)];
}
function getWorkoutCategory(value,items=[]){
  if(WORKOUT_CATEGORIES.includes(value))return value;
  const all=(items||[]).flatMap(item=>getExerciseTopics(item));
  if(all.includes('Коньки'))return 'Коньки';
  if(all.includes('Растяжка'))return 'Растяжка';
  if(all.includes('Физическая подготовка'))return 'Физическая подготовка';
  return 'Бадминтон';
}
function collectLegacyTopics(items=[]){
  const existing=(items||[]).flatMap(item=>getExerciseTopics(item));
  return [...new Set([...DEFAULT_TOPICS,...existing])];
}
function fillTopics(){
  const filterValue=$('topicFilter').value;
  const editValue=$('exTopic').value;
  const filter=$('topicFilter'),edit=$('exTopic');
  filter.innerHTML='';edit.innerHTML='';
  filter.add(new Option('Все темы',''));edit.add(new Option('Без темы',''));
  topics.forEach(topic=>{filter.add(new Option(topic,topic));edit.add(new Option(topic,topic));});
  filter.value=topics.includes(filterValue)?filterValue:'';
  edit.value=topics.includes(editValue)?editValue:'';
  if($('exerciseTopicChoices'))renderExerciseTopicChoices(getSelectedExerciseTopics());
  if($('workoutLogExerciseTopicFilter'))refreshWorkoutExerciseFilters();
}
function getSelectedExerciseTopics(){
  return [...document.querySelectorAll('#exerciseTopicChoices input[type=checkbox]:checked')].map(input=>input.value);
}
function renderExerciseTopicChoices(selected=[]){
  const box=$('exerciseTopicChoices');if(!box)return;
  const chosen=new Set(selected);
  box.innerHTML='';
  topics.forEach(topic=>{
    const label=document.createElement('label');label.className='topic-choice';
    const input=document.createElement('input');input.type='checkbox';input.value=topic;input.checked=chosen.has(topic);
    input.addEventListener('change',()=>{$('exTopic').value=getSelectedExerciseTopics()[0]||'';});
    label.append(input,document.createTextNode(topic));box.append(label);
  });
  $('exTopic').value=selected[0]||'';
}
function fillCategorySelect(id,selected){
  const select=$(id);if(!select)return;
  const value=selected||select.value;select.innerHTML='';
  WORKOUT_CATEGORIES.forEach(category=>select.add(new Option(category,category)));
  select.value=WORKOUT_CATEGORIES.includes(value)?value:'Бадминтон';
}
function renderAll(){
  fillTopics();updateBulkTagOptions();
  renderLibrary();renderPlan();renderPlans();renderWorkoutHistory();
  $('exerciseCount').textContent=`${exercises.length} упражнений`;
  $('storageInfo').textContent=`Локальная копия: ${exercises.length} упражнений, ${plans.length} планов и ${workoutHistory.length} записей о тренировках. Фото хранятся в базе браузера и синхронизируются вместе с карточками.`;
  const historyCount=$('workoutHistoryCount');if(historyCount)historyCount.textContent=workoutHistory.length;
  renderBulkTools();
  if(typeof updateSyncUI==='function')updateSyncUI();
}
function getFilteredExercises(){
  const q=$('searchInput').value.toLowerCase();
  const topic=$('topicFilter').value;
  const level=$('levelFilter').value;
  return exercises.filter(e=>(!topic||getExerciseTopics(e).includes(topic))&&(!level||e.level===level)&&[e.name,e.description,getExerciseTopics(e),e.shots,e.tags,e.zones].flat().join(' ').toLowerCase().includes(q));
}
// The UI values are intentionally different from the data keys. This explicit
// mapping prevents an application-area value from accidentally being written to tags.
const BULK_TAG_TYPES={
  additionalTags:{field:'tags',label:'Дополнительные теги',noun:'дополнительный тег',placeholder:'Дополнительный тег для выбранных карточек'},
  applicationArea:{field:'zones',label:'Область применения',noun:'область применения',placeholder:'Зона корта или часть тела'},
  shotType:{field:'shots',label:'Вид удара',noun:'вид удара',placeholder:'Вид удара для выбранных карточек'}
};
function getSelectedBulkTagType(){
  const key=$('bulkTagType')?.value;
  return Object.prototype.hasOwnProperty.call(BULK_TAG_TYPES,key)?BULK_TAG_TYPES[key]:null;
}
function updateBulkTagOptions(){
  const list=$('existingTagOptions');
  const type=getSelectedBulkTagType();
  const input=$('bulkTagInput');
  if(!list||!input)return;
  list.innerHTML='';
  if(!type){
    input.placeholder='Сначала выберите тип значения';
    $('bulkTagTargetHint').textContent='Выберите тип значения, чтобы указать поле назначения.';
    return;
  }
  const values=[...new Set(exercises.flatMap(e=>Array.isArray(e[type.field])?e[type.field]:[]).map(t=>String(t).trim()).filter(Boolean))].sort((a,b)=>a.localeCompare(b,'ru'));
  values.forEach(value=>list.append(new Option(value,value)));
  input.placeholder=type.placeholder;
  input.setAttribute('aria-label',type.label);
  $('bulkTagTargetHint').textContent=`Значение будет добавлено в поле «${type.label}» у всех выбранных карточек.`;
}
function renderBulkTools(){
  const tools=$('bulkTools');
  if(!tools)return;
  const selectedCount=selectedExerciseIds.size;
  const filteredCount=getFilteredExercises().length;
  tools.classList.toggle('hidden',!selectionMode);
  $('toggleSelectionBtn').textContent=selectionMode?'Завершить выбор':'Выбрать несколько';
  $('selectedCount').textContent=`Выбрано карточек: ${selectedCount}`;
  $('selectAllVisibleBtn').textContent=`Выбрать все найденные (${filteredCount})`;
  $('applyBulkTagBtn').disabled=selectedCount===0;
  $('deleteSelectedBtn').textContent=`Удалить выбранные (${selectedCount})`;
  $('deleteSelectedBtn').disabled=selectedCount===0;
  $('clearSelectionBtn').disabled=selectedCount===0;
}
function renderLibrary(){
  const list=getFilteredExercises();
  $('exerciseGrid').innerHTML='';
  $('emptyLibrary').classList.toggle('hidden',list.length>0);
  list.forEach(e=>{
    const card=document.createElement('article');card.className='exercise-card';
    const thumb=document.createElement('div');thumb.className='thumb';
    if(e.images?.[0]){const img=document.createElement('img');img.src=e.images[0].data;bindImageZoom(img,e.images,0);thumb.append(img);}else thumb.textContent='🏸';
    const body=document.createElement('div');body.className='card-body';
    if(selectionMode){
      const selectLabel=document.createElement('label');selectLabel.className='card-select';
      const checkbox=document.createElement('input');checkbox.type='checkbox';checkbox.checked=selectedExerciseIds.has(String(e.id));
      checkbox.setAttribute('aria-label',`Выбрать ${e.name}`);
      checkbox.onchange=()=>{if(checkbox.checked)selectedExerciseIds.add(String(e.id));else selectedExerciseIds.delete(String(e.id));renderBulkTools();};
      selectLabel.append(checkbox,document.createTextNode('Выбрать'));
      body.append(selectLabel);
    }
    const title=document.createElement('h3');title.textContent=e.name;
    const meta=document.createElement('div');meta.className='muted';meta.textContent=`${getExerciseTopics(e).join(', ')||'Без темы'} · ${e.level||'—'} · ${e.duration||'—'} мин`;
    const chips=document.createElement('div');chips.className='chips';
    [...(e.shots||[]),...(e.tags||[])].slice(0,4).forEach(t=>{const c=document.createElement('span');c.className='chip';c.textContent=t;chips.append(c);});
    const actions=document.createElement('div');actions.className='card-actions';
    const open=document.createElement('button');open.className='button ghost';open.textContent='Карточка';open.onclick=()=>showDetail(e.id);
    const add=document.createElement('button');add.className='button primary';add.textContent='＋ В план';add.onclick=()=>addToPlan(e);
    const remove=document.createElement('button');remove.className='button danger';remove.textContent='Удалить';remove.onclick=()=>deleteExerciseById(e.id);
    actions.append(open,add,remove);body.append(title,meta,chips,actions);card.append(thumb,body);$('exerciseGrid').append(card);
  });
  renderBulkTools();
}
$('searchInput').addEventListener('input',renderLibrary);
$('topicFilter').addEventListener('change',renderLibrary);
$('levelFilter').addEventListener('change',renderLibrary);
$('toggleSelectionBtn').addEventListener('click',()=>{
  selectionMode=!selectionMode;
  if(!selectionMode)selectedExerciseIds.clear();
  renderLibrary();
});
$('selectAllVisibleBtn').addEventListener('click',()=>{
  // Replace the previous selection with exactly the cards matching the current
  // search text and active topic/level filters.
  const matches=getFilteredExercises();
  selectedExerciseIds.clear();
  matches.forEach(e=>selectedExerciseIds.add(String(e.id)));
  renderLibrary();
  toast(`Выбрано карточек по текущему поиску: ${matches.length}`);
});
$('deleteSelectedBtn').addEventListener('click',async()=>{
  const selectedIds=new Set([...selectedExerciseIds].map(String));
  const targets=exercises.filter(e=>selectedIds.has(String(e.id)));
  if(!targets.length){toast('Нет выбранных карточек для удаления');return;}
  const sample=targets.slice(0,4).map(e=>`• ${e.name}`).join('\n');
  const more=targets.length>4?`\n…и ещё ${targets.length-4}`:'';
  const message=`Удалить ${targets.length} карточек из библиотеки?\n\n${sample}${more}\n\nЭто действие нельзя отменить. Сохранённые планы не изменятся: упражнения останутся в них как сохранённые копии.`;
  if(!confirm(message))return;
  exercises=exercises.filter(e=>!selectedIds.has(String(e.id)));
  selectedExerciseIds.clear();
  await persist();
  toast(`Удалено карточек: ${targets.length}`);
});
$('clearSelectionBtn').addEventListener('click',()=>{selectedExerciseIds.clear();renderLibrary();});
$('bulkTagType').addEventListener('change',()=>{
  $('bulkTagInput').value='';
  updateBulkTagOptions();
});
$('applyBulkTagBtn').addEventListener('click',async()=>{
  const value=$('bulkTagInput').value.trim();
  const typeInfo=getSelectedBulkTagType();
  if(!typeInfo){toast('Выберите тип значения');return;}
  const field=typeInfo.field;
  if(!value){toast('Введите значение');return;}
  if(value.includes(',')){toast('Добавляйте по одному значению за раз');return;}
  if(!selectedExerciseIds.size){toast('Сначала выберите карточки');return;}
  let changed=0;
  exercises.forEach(e=>{
    if(!selectedExerciseIds.has(String(e.id)))return;
    if(!Array.isArray(e[field]))e[field]=[];
    const exists=e[field].some(existing=>String(existing).trim().toLocaleLowerCase('ru')===value.toLocaleLowerCase('ru'));
    if(!exists){e[field].push(value);changed++;}
  });
  selectedExerciseIds.clear();
  $('bulkTagInput').value='';
  updateBulkTagOptions();
  await persist();
  toast(changed?`Добавлено: ${typeInfo.noun} — в ${changed} карточек`:'У выбранных карточек такое значение уже есть');
});

function renderTopicManager(){
  const box=$('topicList');box.innerHTML='';
  if(!topics.length){const empty=document.createElement('p');empty.className='muted';empty.textContent='Тем пока нет. Добавьте первую тему выше.';box.append(empty);return;}
  topics.forEach(topic=>{
    const row=document.createElement('div');row.className='topic-row';
    const input=document.createElement('input');input.type='text';input.value=topic;input.setAttribute('aria-label',`Название темы ${topic}`);
    const rename=document.createElement('button');rename.className='button ghost small';rename.textContent='Сохранить';
    rename.onclick=async()=>{
      const next=input.value.trim();
      if(!next){toast('Название темы не может быть пустым');return;}
      if(next===topic){toast('Название не изменилось');return;}
      if(topics.some(t=>t.toLocaleLowerCase('ru')===next.toLocaleLowerCase('ru'))){toast('Такая тема уже существует');return;}
      topics=topics.map(t=>t===topic?next:t);
      exercises.forEach(e=>{if(e.topic===topic)e.topic=next;if(Array.isArray(e.topics))e.topics=e.topics.map(t=>t===topic?next:t);});
      const renameItem=item=>{if(item.topic===topic)item.topic=next;if(Array.isArray(item.topics))item.topics=item.topics.map(t=>t===topic?next:t);};
      plans.forEach(plan=>(plan.items||[]).forEach(renameItem));
      currentPlan.forEach(renameItem);
      workoutHistory.forEach(record=>(record.items||[]).forEach(item=>{if(item.exerciseSnapshot)renameItem(item.exerciseSnapshot);if(item.topic)item.topic=String(item.topic).split(',').map(t=>t.trim()===topic?next:t.trim()).join(', ');}));
      fillTopics();await persist();renderTopicManager();toast('Тема переименована');
    };
    const remove=document.createElement('button');remove.className='button danger small';remove.textContent='Удалить';
    remove.onclick=async()=>{
      const affected=exercises.filter(e=>getExerciseTopics(e).includes(topic)).length;
      const message=affected
        ? `Удалить тему «${topic}»? ${affected} карточек останутся в библиотеке без темы. Сами карточки и их данные не удалятся.`
        : `Удалить тему «${topic}»?`;
      if(!confirm(message))return;
      topics=topics.filter(t=>t!==topic);
      exercises.forEach(e=>{if(e.topic===topic)e.topic='';if(Array.isArray(e.topics))e.topics=e.topics.filter(t=>t!==topic);});
      const removeTopicFromItem=item=>{if(item.topic===topic)item.topic='';if(Array.isArray(item.topics))item.topics=item.topics.filter(t=>t!==topic);};
      plans.forEach(plan=>(plan.items||[]).forEach(removeTopicFromItem));
      currentPlan.forEach(removeTopicFromItem);
      workoutHistory.forEach(record=>(record.items||[]).forEach(item=>{if(item.exerciseSnapshot)removeTopicFromItem(item.exerciseSnapshot);if(item.topic)item.topic=String(item.topic).split(',').map(t=>t.trim()).filter(t=>t!==topic).join(', ');}));
      fillTopics();await persist();renderTopicManager();toast('Тема удалена');
    };
    row.append(input,rename,remove);box.append(row);
  });
}
$('manageTopicsBtn').onclick=()=>{renderTopicManager();$('topicsDialog').showModal();};
$('closeTopicsDialog').onclick=()=>$('topicsDialog').close();
$('closeTopicsDone').onclick=()=>$('topicsDialog').close();
$('addTopicBtn').onclick=async()=>{
  const input=$('newTopicInput');const name=input.value.trim();
  if(!name){toast('Введите название темы');return;}
  if(topics.some(t=>t.toLocaleLowerCase('ru')===name.toLocaleLowerCase('ru'))){toast('Такая тема уже существует');return;}
  topics.push(name);input.value='';fillTopics();await persist();renderTopicManager();toast('Тема добавлена');
};
$('newTopicInput').addEventListener('keydown',ev=>{if(ev.key==='Enter'){ev.preventDefault();$('addTopicBtn').click();}});

function addToPlan(e){currentPlan.push({...structuredClone(e),itemId:uid(),duration:Number(e.duration)||8});renderPlan();switchTab('builder');toast('Добавлено в тренировку');}
function renderPlan(){$('planList').innerHTML='';currentPlan.forEach((e,i)=>{const row=document.createElement('div');row.className='plan-item';const head=document.createElement('div');head.className='plan-item-head';const title=document.createElement('strong');title.textContent=`${i+1}. ${e.name}`;const headActions=document.createElement('div');headActions.className='plan-row-actions';const view=document.createElement('button');view.type='button';view.className='mini-btn';view.textContent='Просмотр';view.onclick=()=>showDetail(e,{readOnly:true});const remove=document.createElement('button');remove.className='mini-btn';remove.textContent='Удалить';remove.onclick=()=>{currentPlan.splice(i,1);renderPlan();};headActions.append(view,remove);head.append(title,headActions);const meta=document.createElement('div');meta.className='muted';meta.textContent=getExerciseTopics(e).join(', ')||'Без темы';const controls=document.createElement('div');controls.className='plan-item-controls';const label=document.createElement('span');label.className='muted';label.textContent='Минуты:';const input=document.createElement('input');input.type='number';input.min='1';input.value=e.duration;input.onchange=()=>{e.duration=Math.max(1,Number(input.value)||1);renderPlan();};const up=document.createElement('button');up.className='mini-btn';up.textContent='↑';up.disabled=i===0;up.onclick=()=>{[currentPlan[i-1],currentPlan[i]]=[currentPlan[i],currentPlan[i-1]];renderPlan();};const down=document.createElement('button');down.className='mini-btn';down.textContent='↓';down.disabled=i===currentPlan.length-1;down.onclick=()=>{[currentPlan[i+1],currentPlan[i]]=[currentPlan[i],currentPlan[i+1]];renderPlan();};controls.append(label,input,up,down);row.append(head,meta,controls);$('planList').append(row);});const total=currentPlan.reduce((s,e)=>s+Number(e.duration||0),0);$('planTotal').textContent=`${total} мин`;$('planItems').textContent=`${currentPlan.length} упражнений`;$('planCount').textContent=currentPlan.length;$('emptyPlan').classList.toggle('hidden',currentPlan.length>0);$('savePlanBtn').disabled=!currentPlan.length;$('clearPlanBtn').disabled=!currentPlan.length;}
$('clearPlanBtn').onclick=()=>{currentPlan=[];renderPlan();};
$('savePlanBtn').onclick=async()=>{const name=$('trainingName').value.trim()||'Тренировка';plans.unshift({id:uid(),name,category:$('trainingCategory').value,date:new Date().toISOString(),items:structuredClone(currentPlan)});currentPlan=[];await persist();$('trainingName').value='Новая тренировка';$('trainingCategory').value='Бадминтон';switchTab('plans');toast('Тренировка сохранена');};
function renderPlans(){
  $('savedPlans').innerHTML='';
  const filter=$('plansCategoryFilter')?.value||'all';
  const visiblePlans=plans.filter(p=>filter==='all'||getWorkoutCategory(p.category,p.items||[])===filter);
  $('emptyPlans').classList.toggle('hidden',visiblePlans.length>0);
  visiblePlans.forEach(p=>{
    const card=document.createElement('div');card.className='saved-plan';
    const h=document.createElement('strong');h.textContent=p.name;
    const items=p.items||[];
    const d=document.createElement('p');d.className='muted';
    p.category=getWorkoutCategory(p.category,items);d.textContent=`${p.category} · ${new Date(p.date).toLocaleDateString('ru-RU')} · ${items.length} упражнений · ${items.reduce((s,x)=>s+Number(x.duration||0),0)} мин`;
    const itemList=document.createElement('div');itemList.className='saved-plan-items';
    items.forEach((item,index)=>{
      const line=document.createElement('div');line.className='saved-plan-item';
      const name=document.createElement('span');name.textContent=`${index+1}. ${item.name} · ${Number(item.duration||0)} мин`;
      const view=document.createElement('button');view.type='button';view.className='mini-btn';view.textContent='Карточка';view.onclick=()=>showDetail(item,{readOnly:true});
      line.append(name,view);itemList.append(line);
    });
    const actions=document.createElement('div');actions.className='card-actions';
    const log=document.createElement('button');log.className='button primary';log.type='button';log.textContent='Записать выполнение';log.onclick=()=>openWorkoutLogDialog(p);
    const edit=document.createElement('button');edit.className='button ghost';edit.type='button';edit.textContent='Открыть копию';
    edit.onclick=()=>{$('trainingName').value=p.name+' — копия';$('trainingCategory').value=getWorkoutCategory(p.category,items);currentPlan=structuredClone(items).map(x=>({...x,itemId:uid()}));renderPlan();switchTab('builder');};
    
const del=document.createElement('button');del.className='button danger';del.type='button';del.textContent='Удалить';
    del.onclick=async()=>{if(confirm('Удалить этот план? Записи о ранее выполненных тренировках сохранятся.')){plans=plans.filter(x=>x.id!==p.id);await persist();}};
    actions.append(log,edit,del);card.append(h,d,itemList,actions);$('savedPlans').append(card);
  });
}
function localDateTimeInputValue(date=new Date()){
  const local=new Date(date.getTime()-date.getTimezoneOffset()*60000);
  return local.toISOString().slice(0,16);
}
function compactExerciseSnapshot(item){
  const snapshot=structuredClone(item||{});
  // Avoid duplicating large base64 images in every history record. The rest of
  // the card's text, technique tags and video references remain available.
  snapshot.images=[];
  delete snapshot.trainingNotes;
  delete snapshot.personalDifficulty;
  return snapshot;
}
function openWorkoutLogDialog(plan,record=null){
  activeWorkoutLogPlan=plan;
  activeWorkoutLogRecordId=record?.id??null;
  $('workoutLogFormTitle').textContent=record?'Редактирование записи о тренировке':'Запись о тренировке';
  $('workoutLogPlanName').textContent=record?'Изменение сохранённой тренировки':(plan.name||'Самостоятельная тренировка');
  $('workoutLogName').value=record?.planName||plan.name||'Самостоятельная тренировка';
  fillCategorySelect('workoutLogCategory',record?.category||getWorkoutCategory(plan.category,plan.items||[]));
  $('workoutLogDate').value=localDateTimeInputValue(record?.date?new Date(record.date):new Date());
  $('workoutLogLocation').value=record?.location||'';
  $('workoutLogPartners').value=record?.partners||'';
  $('workoutLogNote').value=record?.note||'';
  if($('workoutCustomExerciseName'))$('workoutCustomExerciseName').value='';
  const fitnessSelect=$('workoutLogFitnessIcon');
  if(fitnessSelect)fitnessSelect.value=record?.fitnessIcon||'';
  updateWorkoutFitnessIconVisibility();
  const box=$('workoutLogExerciseRows');box.innerHTML='';
  if(record){
    (record.items||[]).forEach(logged=>{
      const source=logged.exerciseSnapshot?structuredClone(logged.exerciseSnapshot):{
        id:logged.exerciseId??null,name:logged.name||'Упражнение',topic:logged.topic||'',topics:String(logged.topic||'').split(',').map(x=>x.trim()).filter(Boolean),duration:logged.plannedMinutes||0
      };
      if(source.id==null&&logged.exerciseId!=null)source.id=logged.exerciseId;
      addWorkoutLogExerciseRow(source,logged);
    });
  }else{
    (plan.items||[]).forEach(item=>addWorkoutLogExerciseRow(item));
  }
  refreshWorkoutExerciseFilters();
  $('workoutLogDialog').showModal();
}
function updateWorkoutFitnessIconVisibility(){
  const wrap=$('workoutLogFitnessIconWrap');
  if(wrap)wrap.classList.toggle('hidden',$('workoutLogCategory')?.value!=='Физическая подготовка');
}
function addWorkoutLogExerciseRow(item,logged=null){
  const box=$('workoutLogExerciseRows');const index=box.children.length;
  const row=document.createElement('div');row.className='workout-log-exercise';row._source=structuredClone(item||{});
  const head=document.createElement('div');head.className='workout-log-exercise-head';
  const name=document.createElement('strong');name.textContent=`${index+1}. ${item?.name||'Упражнение'}`;
  const planned=document.createElement('span');planned.className='muted';planned.textContent=`План: ${Number(item?.duration||0)} мин`;
  const remove=document.createElement('button');remove.type='button';remove.className='mini-btn';remove.textContent='Убрать';remove.onclick=()=>{row.remove();renumberWorkoutLogRows();};
  head.append(name,planned,remove);
  const completeLabel=document.createElement('label');completeLabel.className='workout-log-complete';
  const complete=document.createElement('input');complete.type='checkbox';complete.checked=logged?logged.completed!==false:true;complete.dataset.logField='completed';
  completeLabel.append(complete,document.createTextNode('Выполнено'));
  const fields=document.createElement('div');fields.className='workout-log-fields';
  const repsLabel=document.createElement('label');repsLabel.className='field';repsLabel.textContent='Повторений / раз';
  const reps=document.createElement('input');reps.type='number';reps.min='0';reps.step='1';reps.placeholder='Например, 20';reps.dataset.logField='repetitions';if(logged?.repetitions!==null&&logged?.repetitions!==undefined)reps.value=logged.repetitions;repsLabel.append(reps);
  const minutesLabel=document.createElement('label');minutesLabel.className='field';minutesLabel.textContent='Фактически, мин';
  const minutes=document.createElement('input');minutes.type='number';minutes.min='0';minutes.step='0.5';minutes.placeholder='Например, 10';minutes.dataset.logField='actualMinutes';if(logged?.actualMinutes!==null&&logged?.actualMinutes!==undefined)minutes.value=logged.actualMinutes;minutesLabel.append(minutes);
  fields.append(repsLabel,minutesLabel);
  const comment=document.createElement('textarea');comment.rows=2;comment.placeholder='Короткий комментарий: самочувствие, качество, что улучшить…';comment.dataset.logField='comment';comment.value=logged?.comment||'';
  row.append(head,completeLabel,fields,comment);box.append(row);
}
function renumberWorkoutLogRows(){[...$('workoutLogExerciseRows').children].forEach((row,index)=>{const title=row.querySelector('.workout-log-exercise-head strong');if(title)title.textContent=`${index+1}. ${row._source?.name||'Упражнение'}`;});}
function refreshWorkoutExerciseFilters(){
  const topic=$('workoutLogExerciseTopicFilter'),tag=$('workoutLogExerciseTagFilter'),zone=$('workoutLogExerciseZoneFilter');if(!topic||!tag||!zone)return;
  const topicValue=topic.value,tagValue=tag.value,zoneValue=zone.value;
  const fill=(select,values,label,keep)=>{select.innerHTML='';select.add(new Option(label,''));[...new Set(values.filter(Boolean))].sort((a,b)=>a.localeCompare(b,'ru')).forEach(v=>select.add(new Option(v,v)));select.value=[...select.options].some(o=>o.value===keep)?keep:'';};
  fill(topic,[...exercises.flatMap(getExerciseTopics)],'Все темы',topicValue);
  const topicMatches=exercises.filter(e=>!topic.value||getExerciseTopics(e).includes(topic.value));
  fill(tag,topicMatches.flatMap(e=>e.tags||[]),'Все дополнительные теги',tagValue);
  const tagMatches=topicMatches.filter(e=>!tag.value||(e.tags||[]).includes(tag.value));
  fill(zone,tagMatches.flatMap(e=>e.zones||[]),'Все области',zoneValue);
  const matches=tagMatches.filter(e=>!zone.value||(e.zones||[]).includes(zone.value));
  const select=$('workoutAddExerciseSelect'),selected=select.value;select.innerHTML='';
  select.add(new Option(matches.length?`Подходящих упражнений: ${matches.length}`:'Нет подходящих упражнений',''));
  matches.forEach(e=>select.add(new Option(`${e.name} · ${getExerciseTopics(e).join(', ')||'Без темы'}`,String(e.id))));
  if([...select.options].some(o=>o.value===selected))select.value=selected;
}
$('closeWorkoutLogDialog').onclick=()=>{$('workoutLogDialog').close();activeWorkoutLogPlan=null;activeWorkoutLogRecordId=null;};
$('cancelWorkoutLogBtn').onclick=()=>{$('workoutLogDialog').close();activeWorkoutLogPlan=null;activeWorkoutLogRecordId=null;};
$('workoutLogCategory').addEventListener('change',updateWorkoutFitnessIconVisibility);
$('workoutAddExerciseBtn').onclick=()=>{const id=$('workoutAddExerciseSelect').value;const e=exercises.find(x=>String(x.id)===String(id));if(!e){toast('Сначала выберите упражнение');return;}addWorkoutLogExerciseRow({...structuredClone(e),duration:Number(e.duration)||8});};
['workoutLogExerciseTopicFilter','workoutLogExerciseTagFilter','workoutLogExerciseZoneFilter'].forEach(id=>$(id).addEventListener('change',refreshWorkoutExerciseFilters));
$('newWorkoutLogBtn').onclick=()=>openWorkoutLogDialog({id:null,name:'Самостоятельная тренировка',category:'Бадминтон',items:[]});
$('workoutLogForm').addEventListener('submit',async ev=>{
  ev.preventDefault();
  if(!activeWorkoutLogPlan)return;
  const dateValue=$('workoutLogDate').value;
  const date=new Date(dateValue);
  if(!dateValue||Number.isNaN(date.getTime())){alert('Укажи корректные дату и время тренировки.');return;}
  const rows=[...$('workoutLogExerciseRows').children];
  const items=rows.map((row,index)=>{
    const get=field=>row.querySelector(`[data-log-field="${field}"]`);
    const repsRaw=get('repetitions').value.trim();
    const minutesRaw=get('actualMinutes').value.trim();
    const source=row._source||{};
    return {
      exerciseId:source.id??null,
      name:source.name||'Упражнение',
      topic:getExerciseTopics(source).join(', '),
      completed:get('completed').checked,
      plannedMinutes:Number(source.duration)||0,
      repetitions:repsRaw===''?null:Math.max(0,Number(repsRaw)||0),
      actualMinutes:minutesRaw===''?null:Math.max(0,Number(minutesRaw)||0),
      comment:get('comment').value.trim(),
      exerciseSnapshot:compactExerciseSnapshot(source)
    };
  });
  const existingIndex=activeWorkoutLogRecordId===null?-1:workoutHistory.findIndex(x=>x.id===activeWorkoutLogRecordId);
  const previous=existingIndex>=0?workoutHistory[existingIndex]:null;
  const record={
    ...(previous||{}),
    id:previous?.id??uid(),planId:previous?.planId??activeWorkoutLogPlan.id??null,
    planName:$('workoutLogName').value.trim()||activeWorkoutLogPlan.name||'Тренировка',category:$('workoutLogCategory').value,
    date:date.toISOString(),location:$('workoutLogLocation').value.trim(),
    partners:$('workoutLogPartners').value.trim(),note:$('workoutLogNote').value.trim(),items
  };
  if(record.category==='Физическая подготовка'){
    const chosen=$('workoutLogFitnessIcon')?.value||'';
    if(chosen)record.fitnessIcon=chosen;else delete record.fitnessIcon;
  }else delete record.fitnessIcon;
  if(existingIndex>=0)workoutHistory[existingIndex]=record;else workoutHistory.unshift(record);
  activeWorkoutLogPlan=null;activeWorkoutLogRecordId=null;
  $('workoutLogDialog').close();
  await persist();
  switchTab('history');
  toast(previous?'Запись тренировки обновлена':'Выполнение тренировки записано');
});
$('workoutAddCustomExerciseBtn').onclick=()=>{const name=$('workoutCustomExerciseName').value.trim();if(!name){toast('Введите название упражнения');return;}addWorkoutLogExerciseRow({id:null,name,topic:'',topics:[],duration:0});$('workoutCustomExerciseName').value='';};
function createPlanFromHistory(record){
  currentPlan=(record.items||[]).map(item=>{
    const current=exercises.find(e=>String(e.id)===String(item.exerciseId));
    const source=item.exerciseSnapshot||current||{id:item.exerciseId,name:item.name,topic:item.topic||'',duration:item.plannedMinutes||8};
    return {...structuredClone(source),itemId:uid(),duration:Number(item.actualMinutes)||Number(item.plannedMinutes)||Number(source.duration)||8};
  });
  $('trainingName').value=`${record.planName||'Тренировка'} — по журналу`;fillCategorySelect('trainingCategory',record.category||getWorkoutCategory('',record.items||[]));
  renderPlan();switchTab('builder');toast('План подготовлен по записи из журнала');
}
function formatLoggedDate(value){
  const date=new Date(value);
  return Number.isNaN(date.getTime())?String(value||'Дата не указана'):date.toLocaleString('ru-RU',{dateStyle:'medium',timeStyle:'short'});
}
function renderWorkoutHistory(){
  const list=$('workoutHistoryList'),empty=$('emptyWorkoutHistory'),summary=$('workoutHistorySummary'),progress=$('exerciseProgressList');
  if(!list||!empty||!summary||!progress)return;
  list.innerHTML='';progress.innerHTML='';
  renderWorkoutStatistics();
  const categoryFiltered=workoutHistory.filter(record=>activeHistoryCategory==='all'||getWorkoutCategory(record.category,record.items||[])===activeHistoryCategory);
  const ordered=categoryFiltered.sort((a,b)=>new Date(b.date)-new Date(a.date));
  const allItems=workoutHistory.flatMap(entry=>entry.items||[]);
  const completed=allItems.filter(item=>item.completed!==false);
  const trackedMinutes=completed.reduce((sum,item)=>sum+(Number(item.actualMinutes)||0),0);
  const trackedReps=completed.reduce((sum,item)=>sum+(Number(item.repetitions)||0),0);
  summary.innerHTML='';
  [
    [workoutHistory.length,'Тренировок'],
    [completed.length,'Выполненных упражнений'],
    [`${trackedMinutes} мин`,'Записанное время'],
    [trackedReps,'Повторений']
  ].forEach(([value,label])=>{
    const stat=document.createElement('div');stat.className='history-stat';
    const strong=document.createElement('strong');strong.textContent=String(value);
    const caption=document.createElement('span');caption.textContent=label;
    stat.append(strong,caption);summary.append(stat);
  });
  empty.classList.toggle('hidden',ordered.length>0);
  ordered.forEach(record=>{
    const card=document.createElement('article');card.className='saved-plan history-card';
    const head=document.createElement('div');head.className='history-card-head';
    const title=document.createElement('strong');title.textContent=record.planName||'Тренировка';
    const date=document.createElement('span');date.className='muted';date.textContent=formatLoggedDate(record.date);
    head.append(title,date);
    const items=record.items||[];
    const done=items.filter(item=>item.completed!==false).length;
    const minutes=items.filter(item=>item.completed!==false).reduce((sum,item)=>sum+(Number(item.actualMinutes)||0),0);
    const reps=items.filter(item=>item.completed!==false).reduce((sum,item)=>sum+(Number(item.repetitions)||0),0);
    const meta=document.createElement('p');meta.className='muted history-meta';
    const facts=[getWorkoutCategory(record.category,items),`${done} из ${items.length} упражнений выполнено`];
    if(minutes)facts.push(`${minutes} мин`);if(reps)facts.push(`${reps} повторений`);
    if(record.location)facts.push(`Место: ${record.location}`);if(record.partners)facts.push(`С кем: ${record.partners}`);
    meta.textContent=facts.join(' · ');
    card.append(head,meta);
    if(record.note){const note=document.createElement('p');note.className='history-note';note.textContent=record.note;card.append(note);}
    const details=document.createElement('details');details.className='history-details';
    const summaryLine=document.createElement('summary');summaryLine.textContent='Результаты по упражнениям';details.append(summaryLine);
    items.forEach((item,index)=>{
      const line=document.createElement('div');line.className='history-exercise-line';
      const info=document.createElement('div');info.className='history-exercise-info';
      const exerciseName=document.createElement('strong');exerciseName.textContent=`${index+1}. ${item.name||'Упражнение'}`;
      const pieces=[item.completed===false?'Не выполнено':'Выполнено'];
      if(item.repetitions!==null&&item.repetitions!==undefined)pieces.push(`${item.repetitions} раз`);
      if(item.actualMinutes!==null&&item.actualMinutes!==undefined)pieces.push(`${item.actualMinutes} мин`);
      const values=document.createElement('span');values.className='muted';values.textContent=pieces.join(' · ');
      info.append(exerciseName,values);
      if(item.comment){const comment=document.createElement('p');comment.className='history-exercise-comment';comment.textContent=item.comment;info.append(comment);}
      const view=document.createElement('button');view.type='button';view.className='mini-btn';view.textContent='Карточка';
      view.onclick=()=>{const current=exercises.find(e=>String(e.id)===String(item.exerciseId));const snapshot=item.exerciseSnapshot?{...item.exerciseSnapshot,images:current?.images||[]}:current;if(snapshot)showDetail(snapshot,{readOnly:true});else toast('Карточка упражнения больше недоступна');};
      line.append(info,view);details.append(line);
    });
    card.append(details);
    const actions=document.createElement('div');actions.className='card-actions';
    const edit=document.createElement('button');edit.type='button';edit.className='button primary';edit.textContent='Редактировать';edit.onclick=()=>openWorkoutLogDialog({id:record.planId??null,name:record.planName||'Тренировка',category:record.category,items:[]},record);
    const reuse=document.createElement('button');reuse.type='button';reuse.className='button ghost';reuse.textContent='Собрать план по этой записи';reuse.onclick=()=>createPlanFromHistory(record);
    const remove=document.createElement('button');remove.type='button';remove.className='button danger';remove.textContent='Удалить запись';
    remove.onclick=async()=>{if(confirm('Удалить эту запись из журнала?')){workoutHistory=workoutHistory.filter(x=>x.id!==record.id);await persist();}};
    actions.append(edit,reuse,remove);card.append(actions);list.append(card);
  });
  const aggregates=new Map();
  workoutHistory.forEach(record=>{
    (record.items||[]).forEach(item=>{
      if(item.completed===false)return;
      const key=String(item.exerciseId??item.name);
      if(!aggregates.has(key))aggregates.set(key,{name:item.name||'Упражнение',sessions:0,repetitions:0,minutes:0,lastDate:null});
      const stat=aggregates.get(key);stat.sessions++;
      stat.repetitions+=Number(item.repetitions)||0;stat.minutes+=Number(item.actualMinutes)||0;
      if(!stat.lastDate||new Date(record.date)>new Date(stat.lastDate))stat.lastDate=record.date;
    });
  });
  const sortedStats=[...aggregates.values()].sort((a,b)=>b.sessions-a.sessions||new Date(b.lastDate)-new Date(a.lastDate));
  if(!sortedStats.length){const p=document.createElement('p');p.className='muted';p.textContent='Статистика появится после первых записанных тренировок.';progress.append(p);}
  sortedStats.forEach(stat=>{
    const row=document.createElement('div');row.className='progress-exercise';
    const name=document.createElement('strong');name.textContent=stat.name;
    const values=document.createElement('span');values.className='muted';
    const pieces=[`${stat.sessions} тренировок`];if(stat.repetitions)pieces.push(`${stat.repetitions} повторений`);if(stat.minutes)pieces.push(`${stat.minutes} мин`);pieces.push(`последний раз: ${new Date(stat.lastDate).toLocaleDateString('ru-RU')}`);
    values.textContent=pieces.join(' · ');row.append(name,values);progress.append(row);
  });
}

document.querySelectorAll('[data-history-category]').forEach(button=>button.addEventListener('click',()=>{
  activeHistoryCategory=button.dataset.historyCategory;
  document.querySelectorAll('[data-history-category]').forEach(b=>b.classList.toggle('active',b===button));
  renderWorkoutHistory();
}));
$('plansCategoryFilter')?.addEventListener('change',renderPlans);
$('historyStatsMode')?.addEventListener('change',()=>{historyStatsMode=$('historyStatsMode').value;renderWorkoutStatistics();});
$('historyStatsAnchor')?.addEventListener('change',renderWorkoutStatistics);
const HISTORY_CATEGORY_COLORS={
  'Бадминтон':'#3978d5',
  'Растяжка':'#9b70c8',
  'Физическая подготовка':'#e28a36',
  'Коньки':'#269b91'
};
const HISTORY_CATEGORY_ICONS={
  'Бадминтон':'🏸',
  'Растяжка':'🧘',
  'Физическая подготовка':'🏋️',
  'Коньки':'⛸️'
};
// Pictograms for the body areas trained in physical-preparation sessions.
// All of them use the same category background; only the white pictogram changes.
const FITNESS_AREA_ICONS={
  legs:{label:'Ноги',svg:'<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M9 4h6l1 10-2 4-1 10H7l2-11-2-5zM18 4h6l-1 9 3 5 1 10h-6l-2-10-3-5z" fill="currentColor"/><path d="M8 4h16l-1 5H9z" fill="currentColor"/></svg>'},
  arms:{label:'Руки и верх тела',svg:'<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M12 5c-2 0-3 2-3 4l-3 5-3-2-2 3 5 5c1 1 3 1 4 0l3-5 2 3 3-1 2-5 3 4 4-2-5-8c-1-2-3-2-4 0l-3 4-2-3c0-1-1-2-2-2z" fill="currentColor"/><path d="M13 15h8l3 13H9z" fill="currentColor"/></svg>'},
  core:{label:'Пресс и мышцы кора',emoji:'\u{1F938}'},
  full:{label:'Всё тело',emoji:'\u{1F525}'},
  general:{label:'Физическая подготовка',svg:'<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M4 12h4v8H4zm20 0h4v8h-4zM8 14h16v4H8zM2 10h2v12H2zm26 0h2v12h-2z" fill="currentColor"/></svg>'}
};
let historyStatsSelectedCategories=new Set(WORKOUT_CATEGORIES);
function getFitnessBodyAreas(record){
  if(record?.fitnessIcon&&FITNESS_AREA_ICONS[record.fitnessIcon])return [record.fitnessIcon];
  const zones=(record.items||[]).filter(item=>item.completed!==false).flatMap(item=>{
    const snapshot=item.exerciseSnapshot||{};
    const values=snapshot.zones??item.zones??[];
    return Array.isArray(values)?values:[String(values||'')];
  }).join(' ').toLocaleLowerCase('ru');
  if(!zones.trim())return ['general'];
  if(/все тело|всё тело|full.?body|всё тело целиком/.test(zones))return ['full'];
  const areas=[];
  if(/ног|нижн|бедр|ягодиц|икр|голен|квадриц|бицепс бедра|перемещен|взрывн/.test(zones))areas.push('legs');
  if(/рук|верх тела|плеч|лопат|предплеч|бицепс|трицепс|груд|спин/.test(zones))areas.push('arms');
  if(/кор|пресс|живот|abdomen|abs/.test(zones))areas.push('core');
  return areas.length?areas:['general'];
}
function createHistoryCategoryBadge(category,compact=false,fitnessArea=null){
  const badge=document.createElement('span');
  badge.className=`history-category-badge${compact?' compact':''}${category==='Физическая подготовка'?' fitness-category-badge':''}`;
  badge.style.setProperty('--category-color',HISTORY_CATEGORY_COLORS[category]||'#718096');
  if(category==='Физическая подготовка'){
    const area=FITNESS_AREA_ICONS[fitnessArea||'general']||FITNESS_AREA_ICONS.general;
    if(area.emoji)badge.textContent=area.emoji;else badge.innerHTML=area.svg;
    badge.title=area.label;
    badge.setAttribute('aria-label',area.label);
  }else{
    badge.textContent=HISTORY_CATEGORY_ICONS[category]||'●';
    badge.title=category;
    badge.setAttribute('aria-label',category);
  }
  return badge;
}
function appendHistoryCategoryBadges(container,records,compact=true){
  const categories=[...new Set(records.map(record=>record.category))];
  categories.forEach(category=>{
    if(category==='Физическая подготовка'){
      const fitnessRecords=records.filter(record=>record.category===category);
      const areas=[...new Set(fitnessRecords.flatMap(getFitnessBodyAreas))];
      areas.forEach(area=>container.append(createHistoryCategoryBadge(category,compact,area)));
    }else container.append(createHistoryCategoryBadge(category,compact));
  });
}
function renderWorkoutStatistics(){
  const box=$('workoutStatistics');if(!box)return;box.innerHTML='';
  const anchorValue=$('historyStatsAnchor')?.value;
  const anchor=anchorValue?new Date(anchorValue+'T12:00:00'):new Date();
  const year=anchor.getFullYear();
  const allRecords=workoutHistory.map(r=>({...r,category:getWorkoutCategory(r.category,r.items||[])}))
    .map(r=>({...r,_date:new Date(r.date)})).filter(r=>!Number.isNaN(r._date.getTime()));
  const categories=WORKOUT_CATEGORIES;
  const records=historyStatsMode==='year'
    ?allRecords.filter(r=>r._date.getFullYear()===year)
    :historyStatsMode==='month'
      ?allRecords.filter(r=>r._date.getFullYear()===year&&r._date.getMonth()===anchor.getMonth())
      :allRecords.filter(r=>{const start=new Date(anchor);start.setDate(start.getDate()-((start.getDay()+6)%7));start.setHours(0,0,0,0);const end=new Date(start);end.setDate(end.getDate()+7);return r._date>=start&&r._date<end;});
  const total=document.createElement('div');total.className='history-stat';
  const strong=document.createElement('strong');strong.textContent=String(records.length);
  const caption=document.createElement('span');caption.textContent=historyStatsMode==='year'?`Тренировок за ${year} год`:historyStatsMode==='month'?`Тренировок за ${anchor.toLocaleDateString('ru-RU',{month:'long',year:'numeric'})}`:'Тренировок за неделю';
  total.append(strong,caption);box.append(total);
  if(historyStatsMode==='year'){
    const legend=document.createElement('div');legend.className='stats-category-legend';
    categories.forEach(category=>{
      const label=document.createElement('label');label.className='stats-category-toggle';
      const input=document.createElement('input');input.type='checkbox';input.checked=historyStatsSelectedCategories.has(category);
      input.addEventListener('change',()=>{if(input.checked)historyStatsSelectedCategories.add(category);else historyStatsSelectedCategories.delete(category);renderWorkoutStatistics();});
      const swatch=document.createElement('i');swatch.style.background=HISTORY_CATEGORY_COLORS[category];
      const text=document.createElement('span');text.textContent=category;
      label.append(input,swatch,text);legend.append(label);
    });
    box.append(legend);
  }
  const visible=categories.filter(c=>historyStatsSelectedCategories.has(c));
  const summary=document.createElement('div');summary.className='stats-category-summary';
  categories.forEach(category=>{
    const count=records.filter(r=>r.category===category).length;
    const item=document.createElement('div');item.className='stat-category-row';
    const label=document.createElement('span');label.textContent=category;
    const track=document.createElement('div');track.className='stat-bar-track';
    const bar=document.createElement('div');bar.className='stat-bar';bar.style.background=HISTORY_CATEGORY_COLORS[category];bar.style.width=`${records.length?count/records.length*100:0}%`;
    track.append(bar);const value=document.createElement('strong');value.textContent=String(count);item.append(label,track,value);summary.append(item);
  });
  box.append(summary);
  if(historyStatsMode==='year'){
    const chart=document.createElement('div');chart.className='year-column-chart';chart.setAttribute('role','img');chart.setAttribute('aria-label',`Количество тренировок по месяцам за ${year}`);
    const max=Math.max(1,...Array.from({length:12},(_,m)=>Math.max(0,...visible.map(c=>records.filter(r=>r.category===c&&r._date.getMonth()===m).length))));
    for(let m=0;m<12;m++){
      const group=document.createElement('div');group.className='year-column-month';
      const bars=document.createElement('div');bars.className='year-column-bars';
      visible.forEach(category=>{
        const count=records.filter(r=>r.category===category&&r._date.getMonth()===m).length;
        const bar=document.createElement('div');bar.className='year-column-bar';bar.style.height=`${count/max*100}%`;bar.style.background=HISTORY_CATEGORY_COLORS[category];bar.title=`${category}: ${count}`;bar.setAttribute('aria-label',`${category}: ${count}`);
        bars.append(bar);
      });
      const label=document.createElement('span');label.textContent=new Date(year,m,1).toLocaleDateString('ru-RU',{month:'short'});
      const totalMonth=document.createElement('small');totalMonth.textContent=String(records.filter(r=>r._date.getMonth()===m&&visible.includes(r.category)).length);
      group.append(bars,totalMonth,label);chart.append(group);
    }
    box.append(chart);
  }else if(historyStatsMode==='week'){
    const start=new Date(anchor);start.setDate(start.getDate()-((start.getDay()+6)%7));start.setHours(0,0,0,0);
    const calendar=document.createElement('div');calendar.className='week-calendar color-calendar';
    for(let i=0;i<7;i++){
      const day=new Date(start);day.setDate(start.getDate()+i);const next=new Date(day);next.setDate(day.getDate()+1);
      const dayRecords=records.filter(r=>r._date>=day&&r._date<next);
      const cell=document.createElement('button');cell.type='button';cell.className='week-day calendar-day';cell.setAttribute('aria-label',day.toLocaleDateString('ru-RU'));
      const label=document.createElement('strong');label.textContent=day.toLocaleDateString('ru-RU',{weekday:'short',day:'numeric'});
      const n=document.createElement('span');n.textContent=dayRecords.length?`${dayRecords.length} тр.`:'—';cell.append(label,n);
      const badges=document.createElement('div');badges.className='calendar-category-badges';
      appendHistoryCategoryBadges(badges,dayRecords,true);
      cell.append(badges);cell.addEventListener('click',()=>showStatisticsDay(day,allRecords,box));calendar.append(cell);
    }
    box.append(calendar);
  }else{
    const monthStart=new Date(year,anchor.getMonth(),1),monthEnd=new Date(year,anchor.getMonth()+1,0);
    const gridStart=new Date(monthStart);gridStart.setDate(1-((gridStart.getDay()+6)%7));
    const calendarWrap=document.createElement('div');calendarWrap.className='month-calendar-wrap';
    const nav=document.createElement('div');nav.className='month-calendar-nav';
    const prev=document.createElement('button');prev.type='button';prev.className='button ghost';prev.textContent='‹ Предыдущий';
    const title=document.createElement('strong');title.textContent=monthStart.toLocaleDateString('ru-RU',{month:'long',year:'numeric'});
    const next=document.createElement('button');next.type='button';next.className='button ghost';next.textContent='Следующий ›';
    const shiftMonth=delta=>{const d=new Date(anchor);d.setMonth(d.getMonth()+delta);$('historyStatsAnchor').value=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;renderWorkoutStatistics();};
    prev.addEventListener('click',()=>shiftMonth(-1));next.addEventListener('click',()=>shiftMonth(1));nav.append(prev,title,next);calendarWrap.append(nav);
    const grid=document.createElement('div');grid.className='month-calendar';
    ['Пн','Вт','Ср','Чт','Пт','Сб','Вс'].forEach(d=>{const h=document.createElement('strong');h.className='month-weekday';h.textContent=d;grid.append(h);});
    const cursor=new Date(gridStart);
    while(cursor<=monthEnd||cursor.getDay()!==1){
      const day=new Date(cursor);const nextDay=new Date(day);nextDay.setDate(day.getDate()+1);
      const dayRecords=allRecords.filter(r=>r._date>=day&&r._date<nextDay);
      const cell=document.createElement('button');cell.type='button';cell.className='month-calendar-day'+(day.getMonth()!==anchor.getMonth()?' outside-month':'');
      const num=document.createElement('span');num.className='month-day-number';num.textContent=String(day.getDate());cell.append(num);
      const badges=document.createElement('div');badges.className='calendar-category-badges month-category-badges';
      appendHistoryCategoryBadges(badges,dayRecords,true);
      if(dayRecords.length){const count=document.createElement('small');count.textContent=`${dayRecords.length} тр.`;cell.append(count);}
      cell.append(badges);cell.addEventListener('click',()=>showStatisticsDay(day,allRecords,box));grid.append(cell);
      cursor.setDate(cursor.getDate()+1);
    }
    calendarWrap.append(grid);box.append(calendarWrap);
  }
}
function showStatisticsDay(day,allRecords,container){
  let panel=container.querySelector('.statistics-day-details');
  if(!panel){panel=document.createElement('div');panel.className='statistics-day-details';container.append(panel);}
  panel.innerHTML='';
  const next=new Date(day);next.setDate(day.getDate()+1);
  const entries=allRecords.filter(r=>r._date>=day&&r._date<next);
  const heading=document.createElement('strong');heading.textContent=day.toLocaleDateString('ru-RU',{weekday:'long',day:'numeric',month:'long',year:'numeric'});panel.append(heading);
  if(!entries.length){const empty=document.createElement('p');empty.textContent='Тренировок в этот день нет.';panel.append(empty);return;}
  entries.forEach(record=>{const row=document.createElement('div');row.className='statistics-day-entry';if(record.category==='Физическая подготовка')getFitnessBodyAreas(record).forEach(area=>row.append(createHistoryCategoryBadge(record.category,true,area)));else row.append(createHistoryCategoryBadge(record.category,true));const category=document.createElement('small');category.className='statistics-entry-category';category.textContent=record.category;const title=document.createElement('span');title.textContent=record.planName||record.title||record.name||record.category;row.append(category,title);panel.append(row);});
}
function resetForm(){ $('exerciseForm').reset();$('exerciseId').value='';$('exTopic').value='';renderExerciseTopicChoices([]);$('exDuration').value=8;pendingImages=[];existingImageUrls=[];$('imagePreview').innerHTML='';$('existingImages').innerHTML='';$('videoFields').innerHTML='';$('deleteExerciseBtn').classList.add('hidden');$('dialogTitle').textContent='Новое упражнение';}
function videoRow(v={title:'',url:'',note:''}){const row=document.createElement('div');row.className='video-row';['title','url','note'].forEach((k,i)=>{const input=document.createElement('input');input.placeholder=['Название видео','https://…','Комментарий'][i];input.value=v[k]||'';input.dataset.key=k;row.append(input);});const rm=document.createElement('button');rm.type='button';rm.className='mini-btn';rm.textContent='×';rm.onclick=()=>row.remove();row.append(rm);$('videoFields').append(row);}
$('addVideoBtn').onclick=()=>videoRow();
$('exImages').addEventListener('change',async ev=>{for(const file of ev.target.files){if(!file.type.startsWith('image/'))continue;const data=await resizeImage(file);pendingImages.push({name:file.name,data});}renderImagePreviews();ev.target.value='';});
function resizeImage(file){return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>{const img=new Image();img.onload=()=>{const max=1400,scale=Math.min(1,max/Math.max(img.width,img.height)),canvas=document.createElement('canvas');canvas.width=Math.round(img.width*scale);canvas.height=Math.round(img.height*scale);canvas.getContext('2d').drawImage(img,0,0,canvas.width,canvas.height);resolve(canvas.toDataURL('image/jpeg',.82));};img.onerror=reject;img.src=reader.result;};reader.onerror=reject;reader.readAsDataURL(file);});}
function renderImagePreviews(){const box=$('imagePreview');box.innerHTML='';const allImages=[...existingImageUrls,...pendingImages];pendingImages.forEach((im,i)=>{const wrap=document.createElement('div');wrap.style.position='relative';const img=document.createElement('img');img.src=im.data;img.title='Нажмите, чтобы увеличить';bindImageZoom(img,allImages,existingImageUrls.length+i);const b=document.createElement('button');b.className='mini-btn';b.type='button';b.textContent='×';b.onclick=()=>{pendingImages.splice(i,1);renderImagePreviews();};wrap.append(img,b);box.append(wrap);});}
function editExercise(id){const e=exercises.find(x=>x.id===id);if(!e)return;resetForm();$('dialogTitle').textContent='Редактировать упражнение';$('exerciseId').value=e.id;$('exName').value=e.name;$('exDescription').value=e.description||'';$('exTopic').value=e.topic||'';renderExerciseTopicChoices(getExerciseTopics(e));$('exLevel').value=e.level;$('exDuration').value=e.duration;$('exFormat').value=e.format||'Индивидуально';$('exShots').value=(e.shots||[]).join(', ');$('exTags').value=(e.tags||[]).join(', ');$('exZones').value=(e.zones||[]).join(', ');$('exEquipment').value=e.equipment||'';$('exNotes').value=e.notes||'';existingImageUrls=structuredClone(e.images||[]);renderExistingImages();(e.videos||[]).forEach(videoRow);$('deleteExerciseBtn').classList.remove('hidden');$('exerciseDialog').showModal();}
function renderExistingImages(){const box=$('existingImages');box.innerHTML='';const allImages=[...existingImageUrls,...pendingImages];existingImageUrls.forEach((im,i)=>{const wrap=document.createElement('div');wrap.style.position='relative';const img=document.createElement('img');img.src=im.data;img.title='Нажмите, чтобы увеличить';bindImageZoom(img,allImages,i);const b=document.createElement('button');b.type='button';b.className='mini-btn';b.textContent='×';b.onclick=()=>{existingImageUrls.splice(i,1);renderExistingImages();};wrap.append(img,b);box.append(wrap);});}
$('addExerciseBtn').onclick=()=>{resetForm();$('exerciseDialog').showModal();};
$('closeDialog').onclick=()=>$('exerciseDialog').close();
async function deleteExerciseById(id){
  const exercise=exercises.find(e=>String(e.id)===String(id));if(!exercise)return;
  if(!confirm(`Удалить упражнение «${exercise.name}» из библиотеки? Сохранённые планы останутся без изменений.`))return;
  exercises=exercises.filter(e=>String(e.id)!==String(id));selectedExerciseIds.delete(String(id));
  await persist();if($('exerciseDialog').open)$('exerciseDialog').close();toast('Упражнение удалено');
}
$('deleteExerciseBtn').onclick=()=>deleteExerciseById($('exerciseId').value);
$('exerciseForm').addEventListener('submit',async ev=>{ev.preventDefault();const id=$('exerciseId').value;const videos=[...$('videoFields').children].map(row=>Object.fromEntries([...row.querySelectorAll('input')].map(i=>[i.dataset.key,i.value.trim()]))).filter(v=>v.url);const old=exercises.find(e=>String(e.id)===id);const images=[...existingImageUrls,...pendingImages];const selectedTopics=getSelectedExerciseTopics();const e={id:old?old.id:Date.now(),name:$('exName').value.trim(),description:$('exDescription').value,topic:selectedTopics[0]||'',topics:selectedTopics,level:$('exLevel').value,duration:Math.max(1,Number($('exDuration').value)||1),format:$('exFormat').value,shots:parseList($('exShots').value),tags:parseList($('exTags').value),zones:parseList($('exZones').value),equipment:$('exEquipment').value,notes:$('exNotes').value,images,videos,personalDifficulty:old?.personalDifficulty||'',trainingNotes:old?.trainingNotes||[]};if(old)exercises=exercises.map(x=>x.id===old.id?e:x);else exercises.unshift(e);await persist();$('exerciseDialog').close();toast(old?'Изменения сохранены':'Упражнение добавлено');});

async function copyLink(value){
  try{
    if(navigator.clipboard&&window.isSecureContext){await navigator.clipboard.writeText(value);toast('Ссылка скопирована');return;}
  }catch{}
  const field=document.createElement('textarea');field.value=value;field.setAttribute('readonly','');
  field.style.position='fixed';field.style.opacity='0';document.body.append(field);field.select();
  let copied=false;try{copied=document.execCommand('copy');}catch{}
  field.remove();
  if(copied)toast('Ссылка скопирована');else window.prompt('Скопируйте ссылку:',value);
}

function getVideoPlatformName(rawUrl){
  try{
    const host=new URL(rawUrl).hostname.toLowerCase().replace(/^(www|m|mobile)\./,'');
    if(host==='youtu.be'||host.endsWith('youtube.com')||host.endsWith('youtube-nocookie.com'))return 'YouTube';
    if(host==='vk.com'||host.endsWith('.vk.com')||host==='vkvideo.ru'||host.endsWith('.vkvideo.ru'))return 'VK';
    if(host==='rutube.ru'||host.endsWith('.rutube.ru'))return 'Rutube';
    if(host==='dzen.ru'||host.endsWith('.dzen.ru'))return 'Дзен';
    if(host==='t.me'||host.endsWith('.telegram.org'))return 'Telegram';
    if(host==='instagram.com'||host.endsWith('.instagram.com'))return 'Instagram';
    if(host==='tiktok.com'||host.endsWith('.tiktok.com'))return 'TikTok';
    if(host==='weixin.qq.com'||host.endsWith('.weixin.qq.com')||host==='wechat.com'||host.endsWith('.wechat.com'))return 'WeChat';
    if(host==='vimeo.com'||host.endsWith('.vimeo.com'))return 'Vimeo';
    if(host==='twitch.tv'||host.endsWith('.twitch.tv'))return 'Twitch';
    if(host==='bilibili.com'||host.endsWith('.bilibili.com'))return 'Bilibili';
    return host.replace(/^www\./,'')||'Ссылка';
  }catch{return 'Ссылка';}
}
// Safe, offline Markdown renderer for exercise descriptions.
// It supports headings, bold/italic, inline code, links, blockquotes and nested lists.
function appendInlineMarkdown(parent,text){
  const pattern=/(`[^`\n]+`|\*\*[^*\n]+?\*\*|__[^_\n]+?__|\*[^*\n]+?\*|_[^_\n]+?_|\[[^\]]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>()]+)/g;
  const source=String(text??'');let cursor=0,match;
  while((match=pattern.exec(source))){
    if(match.index>cursor)parent.append(document.createTextNode(source.slice(cursor,match.index)));
    const token=match[0];let node=null;
    if(token.startsWith('**')||token.startsWith('__')){node=document.createElement('strong');node.textContent=token.slice(2,-2);}
    else if(token.startsWith('`')){node=document.createElement('code');node.textContent=token.slice(1,-1);}
    else if(token.startsWith('*')||token.startsWith('_')){node=document.createElement('em');node.textContent=token.slice(1,-1);}
    else{
      const link=token.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
      if(link){try{const url=new URL(link[2]);if(url.protocol==='http:'||url.protocol==='https:'){node=document.createElement('a');node.textContent=link[1];node.href=url.href;node.target='_blank';node.rel='noopener noreferrer';}}catch{}}
      else if(/^https?:\/\//i.test(token)){
        const suffix=(token.match(/[.,;!?]+$/)||[''])[0];
        const cleanUrl=suffix?token.slice(0,-suffix.length):token;
        try{const url=new URL(cleanUrl);node=document.createElement('a');node.className='video-link';node.textContent=`(${getVideoPlatformName(cleanUrl)})`;node.href=url.href;node.target='_blank';node.rel='noopener noreferrer';if(suffix)node.append(document.createTextNode(suffix));}catch{}
      }
      if(!node)node=document.createTextNode(token);
    }
    parent.append(node);cursor=pattern.lastIndex;
  }
  if(cursor<source.length)parent.append(document.createTextNode(source.slice(cursor)));
}
function markdownListMarker(line){
  const match=String(line).match(/^(\s*)([-+*]|\d+[.)])\s+(.*)$/);
  if(!match)return null;
  return {indent:match[1].replace(/\t/g,'    ').length,type:/^\d/.test(match[2])?'ol':'ul',text:match[3]};
}
function parseMarkdownList(lines,start,indent){
  const first=markdownListMarker(lines[start]);const list=document.createElement(first.type);let i=start,lastItem=null;
  while(i<lines.length){
    if(!lines[i].trim()){
      let next=i;while(next<lines.length&&!lines[next].trim())next++;
      const following=markdownListMarker(lines[next]);
      if(following&&following.indent>=indent){i=next;continue;}
      break;
    }
    const marker=markdownListMarker(lines[i]);
    if(!marker){
      const leading=(lines[i].match(/^\s*/)||[''])[0].replace(/\t/g,'    ').length;
      if(lastItem&&leading>indent){lastItem.append(document.createElement('br'));appendInlineMarkdown(lastItem,lines[i].trim());i++;continue;}
      break;
    }
    if(marker.indent<indent)break;
    if(marker.indent>indent){
      if(lastItem){const nested=parseMarkdownList(lines,i,marker.indent);lastItem.append(nested.node);i=nested.next;continue;}
      break;
    }
    if(marker.type!==first.type)break;
    lastItem=document.createElement('li');appendInlineMarkdown(lastItem,marker.text);list.append(lastItem);i++;
  }
  return {node:list,next:i};
}
function renderMarkdown(markdown){
  const root=document.createElement('div');root.className='markdown-content';
  const lines=String(markdown??'').replace(/\r\n?/g,'\n').split('\n');let i=0;
  while(i<lines.length){
    if(!lines[i].trim()){i++;continue;}
    const heading=lines[i].match(/^(#{1,3})\s+(.+)$/);
    if(heading){const h=document.createElement(`h${heading[1].length}`);appendInlineMarkdown(h,heading[2]);root.append(h);i++;continue;}
    const marker=markdownListMarker(lines[i]);
    if(marker){const parsed=parseMarkdownList(lines,i,marker.indent);root.append(parsed.node);i=Math.max(i+1,parsed.next);continue;}
    if(/^>\s?/.test(lines[i])){
      const quote=document.createElement('blockquote');
      while(i<lines.length&&/^>\s?/.test(lines[i])){const line=lines[i].replace(/^>\s?/,'');if(quote.childNodes.length)quote.append(document.createElement('br'));appendInlineMarkdown(quote,line);i++;}
      root.append(quote);continue;
    }
    const paragraph=document.createElement('p');
    while(i<lines.length&&lines[i].trim()&&!/^(#{1,3})\s+/.test(lines[i])&&!markdownListMarker(lines[i])&&!/^>\s?/.test(lines[i])){
      if(paragraph.childNodes.length)paragraph.append(document.createElement('br'));
      appendInlineMarkdown(paragraph,lines[i]);i++;
    }
    if(paragraph.childNodes.length)root.append(paragraph);else i++;
  }
  return root;
}

// Tap any exercise image to open it in a full-screen viewer.
function bindImageZoom(img,images,index){
  img.classList.add('zoomable-image');img.title='Нажмите, чтобы увеличить';img.setAttribute('role','button');img.tabIndex=0;
  img.setAttribute('aria-label','Открыть изображение в увеличенном размере');
  const open=()=>openImageViewer(images,index);
  img.addEventListener('click',open);
  img.addEventListener('keydown',ev=>{if(ev.key==='Enter'||ev.key===' '){ev.preventDefault();open();}});
}
function openImageViewer(images,index=0){
  lightboxImages=(images||[]).filter(im=>im&&typeof im.data==='string'&&im.data);
  if(!lightboxImages.length)return;
  lightboxIndex=Math.max(0,Math.min(Number(index)||0,lightboxImages.length-1));
  updateImageViewer();
  if(!$('imageViewer').open)$('imageViewer').showModal();
}
function updateImageViewer(){
  const image=lightboxImages[lightboxIndex];$('imageViewerImage').src=image.data;
  $('imageViewerImage').alt=image.name||`Изображение ${lightboxIndex+1}`;
  $('imageViewerCount').textContent=`${lightboxIndex+1} / ${lightboxImages.length}`;
  $('imageViewerCaption').textContent=image.name||'';
  $('imageViewerPrev').disabled=lightboxImages.length<2;
  $('imageViewerNext').disabled=lightboxImages.length<2;
}
function moveImageViewer(delta){if(!lightboxImages.length)return;lightboxIndex=(lightboxIndex+delta+lightboxImages.length)%lightboxImages.length;updateImageViewer();}
$('imageViewerPrev').onclick=()=>moveImageViewer(-1);
$('imageViewerNext').onclick=()=>moveImageViewer(1);
$('closeImageViewer').onclick=()=>$('imageViewer').close();
$('imageViewer').addEventListener('click',ev=>{if(ev.target===$('imageViewer'))$('imageViewer').close();});
$('imageViewer').addEventListener('keydown',ev=>{if(ev.key==='ArrowLeft'){ev.preventDefault();moveImageViewer(-1);}else if(ev.key==='ArrowRight'){ev.preventDefault();moveImageViewer(1);}});

function showDetail(idOrExercise,options={}){
  const e=(idOrExercise&&typeof idOrExercise==='object')?idOrExercise:exercises.find(x=>String(x.id)===String(idOrExercise));
  if(!e)return;
  selectedDetail=e;
  const readOnly=!!options.readOnly;
  $('detailTitle').textContent=e.name;
  $('detailMeta').textContent=`${getExerciseTopics(e).join(', ')||'Без темы'} · ${e.level||'—'} · ${e.duration||'—'} мин · ${e.format||''}`;
  const box=$('detailContent');box.innerHTML='';
  if(e.images?.[0]){const img=document.createElement('img');img.className='detail-hero';img.src=e.images[0].data;bindImageZoom(img,e.images,0);box.append(img);}
  if(e.images?.length>1){const gallery=document.createElement('div');gallery.className='gallery';e.images.slice(1).forEach((im,i)=>{const img=document.createElement('img');img.src=im.data;bindImageZoom(img,e.images,i+1);gallery.append(img);});box.append(gallery);}
  const section=(title,content)=>{if(!content)return;const s=document.createElement('div');s.className='detail-section';const h=document.createElement('h3');h.textContent=title;const p=document.createElement('div');if(title==='Описание')p.append(renderMarkdown(content));else p.textContent=content;s.append(h,p);box.append(s);};
  section('Описание',e.description);section('Виды ударов',(e.shots||[]).join(', '));section('Дополнительные теги',(e.tags||[]).join(', '));section('Область применения (зона корта / часть тела)',(e.zones||[]).join(', '));section('Инвентарь',e.equipment);section('Постоянные заметки',e.notes);
  if(e.videos?.length){
    const s=document.createElement('div');s.className='detail-section';const h=document.createElement('h3');h.textContent='Видео и ссылки';s.append(h);
    e.videos.forEach(v=>{
      if(!v.url)return;
      const item=document.createElement('div');item.className='video-item';
      const info=document.createElement('div');info.className='video-info';
      const platform=getVideoPlatformName(v.url);const isWeChat=platform==='WeChat';
      const title=document.createElement('div');title.className='video-title';title.textContent=(v.title||'Видео')+(v.note?' — '+v.note:'');info.append(title);
      if(isWeChat){const badge=document.createElement('span');badge.className='platform-chip';badge.textContent='(WeChat)';info.append(badge);}
      else{const a=document.createElement('a');a.className='video-link';a.textContent=`(${platform})`;a.href=v.url;a.target='_blank';a.rel='noopener noreferrer';info.append(a);}
      const copy=document.createElement('button');copy.type='button';copy.className='button ghost small copy-link-btn';copy.textContent='Копировать ссылку';copy.onclick=()=>copyLink(v.url);
      item.append(info,copy);s.append(item);
    });
    box.append(s);
  }
  if(!readOnly){
    const pd=document.createElement('div');pd.className='detail-section';const h=document.createElement('h3');h.textContent='Моя оценка сложности';const sel=document.createElement('select');sel.innerHTML='<option value="">Не оценено</option><option>Легко</option><option>Средне</option><option>Трудно</option>';sel.value=e.personalDifficulty||'';sel.onchange=async()=>{e.personalDifficulty=sel.value;await persist();toast('Оценка сохранена');};pd.append(h,sel);box.append(pd);
    const notes=document.createElement('div');notes.className='detail-section';const nh=document.createElement('h3');nh.textContent='Заметка после тренировки';const ta=document.createElement('textarea');ta.rows=2;ta.placeholder='Что получилось, что стоит исправить…';const nb=document.createElement('button');nb.className='button ghost';nb.textContent='Сохранить заметку';nb.onclick=async()=>{e.trainingNotes=e.trainingNotes||[];e.trainingNotes.unshift({date:new Date().toISOString(),text:ta.value});await persist();ta.value='';toast('Заметка сохранена');};notes.append(nh,ta,nb);(e.trainingNotes||[]).slice(0,5).forEach(n=>{const p=document.createElement('p');p.className='muted';p.textContent=`${new Date(n.date).toLocaleDateString('ru-RU')}: ${n.text}`;notes.append(p);});box.append(notes);
  }
  $('detailAddBtn').classList.toggle('hidden',readOnly);$('detailEditBtn').classList.toggle('hidden',readOnly);$('detailDialog').showModal();
}
$('closeDetail').onclick=()=>$('detailDialog').close();$('detailAddBtn').onclick=()=>{if(selectedDetail)addToPlan(selectedDetail);$('detailDialog').close();};$('detailEditBtn').onclick=()=>{if(selectedDetail){const live=exercises.find(x=>String(x.id)===String(selectedDetail.id));if(live){$('detailDialog').close();editExercise(live.id);}}};
$('exerciseGrid').addEventListener('click',ev=>{});
// Canonical bilingual badminton shot labels. Unknown labels are retained verbatim.
const SHOT_TRANSLATIONS={
  'укороченный':'Укороченный (Drop shot)','укороченные':'Укороченный (Drop shot)','укороченный удар':'Укороченный (Drop shot)','укороченные удары':'Укороченный (Drop shot)','дроп':'Укороченный (Drop shot)','drop':'Укороченный (Drop shot)','drop shot':'Укороченный (Drop shot)',
  'смеш':'Смеш (Smash)','смеши':'Смеш (Smash)','смэш':'Смеш (Smash)','смэши':'Смеш (Smash)','smash':'Смеш (Smash)',
  'плоский':'Плоский удар (Drive)','плоские':'Плоский удар (Drive)','плоский удар':'Плоский удар (Drive)','плоские удары':'Плоский удар (Drive)','драйв':'Плоский удар (Drive)','drive':'Плоский удар (Drive)',
  'высокий':'Высокий удар (Clear)','высокие':'Высокий удар (Clear)','высокий удар':'Высокий удар (Clear)','клир':'Высокий удар (Clear)','clear':'Высокий удар (Clear)',
  'свеча':'Свеча (Lob)','свечи':'Свеча (Lob)','лоб':'Свеча (Lob)','lob':'Свеча (Lob)',
  'подставка у сетки':'Подставка у сетки (Net shot)','сеточный':'Подставка у сетки (Net shot)','net shot':'Подставка у сетки (Net shot)',
  'подъём от сетки':'Подъём от сетки (Lift)','подъем от сетки':'Подъём от сетки (Lift)','подъём':'Подъём от сетки (Lift)','подъем':'Подъём от сетки (Lift)','лифт':'Подъём от сетки (Lift)','lift':'Подъём от сетки (Lift)',
  'защитный удар':'Защитный удар (Defensive shot)','defensive shot':'Защитный удар (Defensive shot)',
  'блок':'Блок (Block)','блоки':'Блок (Block)','block':'Блок (Block)',
  'пуш':'Пуш (Push)','push':'Пуш (Push)','подкидка':'Подкидка (Flick)','флик':'Подкидка (Flick)','flick':'Подкидка (Flick)',
  'подача':'Подача (Serve)','serve':'Подача (Serve)',
  'короткая подача':'Короткая подача (Short serve)','short serve':'Короткая подача (Short serve)',
  'длинная подача':'Длинная подача (Long serve)','long serve':'Длинная подача (Long serve)',
  'срезка':'Срезка (Slice)','slice':'Срезка (Slice)',
  'обманный удар':'Обманный удар (Deceptive shot)','deceptive shot':'Обманный удар (Deceptive shot)'
};
function normalizeShotTypes(values){const result=[];for(const raw of values||[]){const value=String(raw).trim();if(!value)continue;const translated=SHOT_TRANSLATIONS[value.toLocaleLowerCase('ru')];const finalValue=translated||value;if(!result.some(x=>x.toLocaleLowerCase('ru')===finalValue.toLocaleLowerCase('ru')))result.push(finalValue);}return result;}
function splitImportedList(value){return String(value||'').split(/[,;；、]/).map(x=>x.trim()).filter(Boolean);}
function parseMarkdownExerciseCards(markdown){
  const source=String(markdown||'').replace(/\r\n?/g,'\n');
  const blocks=[...source.matchAll(/^##\s*Карточка\s+\d+\.\s*(.+?)\s*$/gmi)];
  return blocks.map((match,index)=>{
    const begin=match.index+match[0].length;
    const end=index+1<blocks.length?blocks[index+1].index:source.length;
    const body=source.slice(begin,end);
    const metadata=body.split(/^\*\*Описание\s*\(скопировать в поле «Описание»\):\*\*/mi)[0];
    const readField=(label)=>{
      const escaped=label.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
      // Match a single metadata line only: an empty value stays empty and
      // cannot consume the heading of the next field.
      const re=new RegExp('^[\\t ]*\\*\\*'+escaped+'[\\t ]*:[\\t ]*\\*[\\t ]*\\*[\\t ]*(.*)$','mi');
      const value=metadata.match(re)?.[1]||'';
      return decodePossibleMarkdownArtifact(value);
    };
    let description='';
    const descMatch=body.match(/\*\*Описание\s*\(скопировать в поле «Описание»\):\*\*\s*\n+~~~(?:markdown)?\s*\n([\s\S]*?)\n~~~/i);
    if(descMatch)description=descMatch[1].trim();
    else{
      const alt=body.match(/\*\*Описание[^\n]*\*\*\s*\n+([\s\S]*?)(?=\n\*\*[^\n]+\*\*\s*:|$)/i);
      if(alt)description=alt[1].trim();
    }
    const title=match[1].trim();
    return {
      name:title,
      topic:readField('Основная тема'),
      tags:splitImportedList(readField('Дополнительные теги')),
      zones:splitImportedList(readField('Область применения')),
      // Russian and English shot labels remain separate tags, as in the file.
      shots:splitImportedList(readField('Виды ударов')),
      description
    };
  }).filter(card=>card.name);
}
async function importMarkdownCards(file){
  const parsed=parseMarkdownExerciseCards(await file.text());if(!parsed.length)throw new Error('В файле не найдены карточки формата «## Карточка N. Название»');
  const known=new Set(exercises.map(e=>String(e.name||'').trim().toLocaleLowerCase('ru')));const unique=[];let duplicates=0;
  for(const card of parsed){const key=card.name.toLocaleLowerCase('ru');if(known.has(key)){duplicates++;continue;}known.add(key);unique.push(card);}
  const preview=`Найдено карточек: ${parsed.length}\nНовых для импорта: ${unique.length}\nПропущено совпадений по названию: ${duplicates}\n\nИмпортировать новые карточки? Существующие карточки, планы и заметки не будут изменены.`;
  if(!unique.length){alert(preview+'\n\nНовых карточек нет.');return;}
  if(!confirm(preview))return;
  unique.forEach((card,index)=>{
    if(card.topic&&!topics.some(t=>t.toLocaleLowerCase('ru')===card.topic.toLocaleLowerCase('ru')))topics.push(card.topic);
    const imported={id:`import-${Date.now()}-${index}-${Math.random().toString(16).slice(2,7)}`,name:card.name,description:card.description,topic:card.topic||'',topics:card.topic?[card.topic]:[],level:'Начальный',duration:8,format:'Индивидуально',shots:card.shots,tags:card.tags,zones:card.zones,equipment:'',notes:'',images:[],videos:[],personalDifficulty:'',trainingNotes:[]};
    cleanMarkdownFieldArtifacts([imported]);
    exercises.push(imported);
  });
  fillTopics();await persist();toast(`Импортировано карточек: ${unique.length}`);
}
$('markdownImportInput').onchange=async ev=>{const file=ev.target.files?.[0];if(!file)return;try{await importMarkdownCards(file);}catch(err){alert('Не удалось импортировать Markdown: '+err.message);}finally{ev.target.value='';}};
$('exportBtn').onclick=()=>{const blob=new Blob([JSON.stringify({format:'badminton-training-backup',version:3,exportedAt:new Date().toISOString(),exercises,plans,topics,workoutHistory},null,2)],{type:'application/json'});const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=`badminton-training-${new Date().toISOString().slice(0,10)}.json`;a.click();URL.revokeObjectURL(url);toast('Резервная копия подготовлена');};
$('importInput').onchange=async ev=>{const file=ev.target.files[0];if(!file)return;try{const data=JSON.parse(await file.text());if(data.format!=='badminton-training-backup'||!Array.isArray(data.exercises)||!Array.isArray(data.plans))throw new Error('Неподходящий формат файла');if(!confirm(`Импортировать ${data.exercises.length} упражнений и ${data.plans.length} планов? Текущая библиотека будет заменена.`))return;exercises=data.exercises;plans=data.plans;topics=Array.isArray(data.topics)?[...new Set([...data.topics.map(t=>String(t).trim()).filter(Boolean),'Коньки'])]:collectLegacyTopics(exercises);exercises.forEach(e=>{e.topics=getExerciseTopics(e);e.topic=e.topics[0]||'';});plans.forEach(p=>p.category=getWorkoutCategory(p.category,p.items||[]));if(Array.isArray(data.workoutHistory))workoutHistory=data.workoutHistory;workoutHistory.forEach(r=>r.category=getWorkoutCategory(r.category,r.items||[]));fillTopics();await persist();toast('Данные импортированы');}catch(err){alert('Не удалось импортировать файл: '+err.message);}finally{ev.target.value='';}};
// ---------------- Google Drive synchronisation ----------------
// Apps Script is called as a normal web endpoint (no iframe / HtmlService).
// Reads use Google's documented JSONP pattern. Writes use a simple text/plain
// POST with no-cors; the result is verified with a subsequent JSONP read.
function initSyncBridge(){
  // The endpoint is checked when the user saves the token and syncNow() runs.
  syncBridgeReady=false;
  updateSyncUI();
}
function jsonpRequest(action){
  return new Promise((resolve,reject)=>{
    const callbackName=`__btSyncJsonp_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const script=document.createElement('script');
    const url=new URL(SYNC_EXEC_URL);
    let settled=false;
    const cleanup=()=>{
      if(settled) return;
      settled=true;
      clearTimeout(timer);
      script.remove();
      try{delete window[callbackName];}catch{window[callbackName]=undefined;}
    };
    const timer=setTimeout(()=>{
      cleanup();
      reject(new Error('Google Apps Script не ответил на запрос чтения. Проверьте публикацию Code.gs и доступ к скрипту.'));
    },30000);
    window[callbackName]=(response)=>{
      cleanup();
      if(!response || response.ok!==true){
        reject(new Error(response?.error || 'Google Apps Script вернул некорректный ответ.'));
        return;
      }
      resolve(response);
    };
    script.async=true;
    script.referrerPolicy='no-referrer';
    script.onerror=()=>{
      cleanup();
      reject(new Error('Не удалось обратиться к Google Apps Script. Проверьте URL веб-приложения и публикацию новой версии.'));
    };
    url.searchParams.set('action',action);
    url.searchParams.set('token',syncToken);
    url.searchParams.set('prefix',callbackName);
    url.searchParams.set('_',String(Date.now()));
    script.src=url.toString();
    document.head.appendChild(script);
  });
}
async function callSyncBridge(action,payload=null){
  if(!syncToken) throw new Error('Сначала сохраните SYNC_TOKEN на этом устройстве.');
  if(action==='read' || action==='ping'){
    const response=await jsonpRequest(action);
    syncBridgeReady=true;
    updateSyncUI();
    return action==='read' ? response.record : response;
  }
  if(action==='write'){
    const writeId=`${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const body={action:'write',token:syncToken,payload:{...payload,writeId}};
    const json=JSON.stringify(body);
    if(json.length>7.5*1024*1024) throw new Error('Данные занимают слишком много места для текущей версии синхронизации (лимит около 7,5 МБ). Уменьшите размер или число фотографий.');

    try{
      // text/plain is a CORS-safelisted content type, so the browser does not
      // issue an OPTIONS preflight. The response is intentionally opaque.
      await fetch(SYNC_EXEC_URL,{
        method:'POST',
        mode:'no-cors',
        redirect:'follow',
        headers:{'Content-Type':'text/plain;charset=UTF-8'},
        body:json
      });
    }catch(err){
      throw new Error('Не удалось отправить данные в Google Apps Script: '+(err?.message||String(err)));
    }

    // Since no-cors responses are unreadable, verify the write by reading the
    // record back and checking its unique writeId.
    const response=await jsonpRequest('read');
    syncBridgeReady=true;
    updateSyncUI();
    const current=response.record;
    if(current && current.lastWriteId===writeId){
      return {ok:true,revision:Number(current.revision),updatedAt:current.updatedAt};
    }
    if(current && Number(current.revision)!==Number(payload.baseRevision)){
      return {ok:false,conflict:true,current};
    }
    throw new Error('Google Apps Script принял запрос, но не удалось подтвердить запись в Google Drive. Повторите синхронизацию.');
  }
  throw new Error('Неизвестная операция синхронизации: '+action);
}
function updateSyncUI(){
  const tokenInput=$('syncTokenInput');
  if(tokenInput && tokenInput.value!==syncToken && document.activeElement!==tokenInput) tokenInput.value=syncToken;
  const configured=Boolean(syncToken);
  const status=$('syncStatus');
  const syncButton=$('syncNowBtn'), downloadButton=$('downloadCloudBtn'), uploadButton=$('uploadCloudBtn');
  if(syncButton) syncButton.disabled=!configured || syncInProgress;
  if(downloadButton) downloadButton.disabled=!configured || syncInProgress;
  if(uploadButton) uploadButton.disabled=!configured || syncInProgress;
  if($('saveSyncTokenBtn')) $('saveSyncTokenBtn').disabled=syncInProgress;
  if(status){
    if(syncInProgress) status.textContent='Выполняется синхронизация…';
    else if(syncErrorMessage) status.textContent='Ошибка синхронизации: '+syncErrorMessage;
    else if(!configured) status.textContent='Синхронизация ещё не настроена на этом устройстве. Введите SYNC_TOKEN.';
    else if(!syncBridgeReady) status.textContent='Ключ сохранён. Проверяем соединение с Google Apps Script…';
    else if(syncMeta.dirty) status.textContent='Есть локальные изменения, ожидающие отправки в Google Drive.';
    else status.textContent='Подключение настроено. Локальная копия синхронизирована.';
  }
  const last=$('syncLastSync');
  if(last) last.textContent=syncMeta.lastSyncedAt ? `Последняя синхронизация: ${new Date(syncMeta.lastSyncedAt).toLocaleString('ru-RU')} · версия облака ${syncMeta.revision||0}` : (syncMeta.revision ? `Версия облака: ${syncMeta.revision}` : 'Облачная копия ещё не синхронизировалась.');
}
function scheduleAutoSync(){
  if(!syncToken || applyingCloudData || !navigator.onLine) return;
  clearTimeout(syncTimer);
  syncTimer=setTimeout(()=>syncNow({silent:true}).catch(err=>{
    console.warn('Автоматическая синхронизация не выполнена:',err);
    if($('syncStatus')) $('syncStatus').textContent='Автосинхронизация не выполнена: '+err.message;
  }),1800);
}
function localHasData(){return exercises.length>0 || plans.length>0 || workoutHistory.length>0 || JSON.stringify(topics)!==JSON.stringify(DEFAULT_TOPICS);}
function validateCloudRecord(record){
  if(!record || !Number.isFinite(Number(record.revision))) throw new Error('Google Drive вернул некорректную запись.');
  if(record.data!==null && record.data!==undefined && (!Array.isArray(record.data.exercises) || !Array.isArray(record.data.plans) || (record.data.topics!==undefined && !Array.isArray(record.data.topics)) || (record.data.workoutHistory!==undefined && !Array.isArray(record.data.workoutHistory)))) throw new Error('Формат данных в Google Drive не распознан. Локальная библиотека не изменена.');
  return record;
}
async function applyCloudRecord(record){
  validateCloudRecord(record);
  if(!record.data) throw new Error('В Google Drive пока нет сохранённой библиотеки.');
  applyingCloudData=true;
  try{
    exercises=structuredClone(record.data.exercises);
    plans=structuredClone(record.data.plans);
    topics=Array.isArray(record.data.topics)?[...new Set([...structuredClone(record.data.topics),'Коньки'])]:collectLegacyTopics(exercises);
    exercises.forEach(e=>{e.topics=getExerciseTopics(e);e.topic=e.topics[0]||'';});
    plans.forEach(p=>p.category=getWorkoutCategory(p.category,p.items||[]));
    // Old cloud records don't have workoutHistory. Keep the local journal in that case.
    if(Array.isArray(record.data.workoutHistory))workoutHistory=structuredClone(record.data.workoutHistory);
    workoutHistory.forEach(r=>r.category=getWorkoutCategory(r.category,r.items||[]));
    let repaired=cleanMarkdownFieldArtifacts(exercises);
    for(const plan of plans){
      if(Array.isArray(plan.items))repaired=cleanMarkdownFieldArtifacts(plan.items)||repaired;
    }
    for(const entry of workoutHistory){
      if(Array.isArray(entry.items))repaired=cleanMarkdownFieldArtifacts(entry.items.map(item=>item.exerciseSnapshot).filter(Boolean))||repaired;
    }
    await putRecord('exercises',exercises);
    await putRecord('plans',plans);
    await putRecord('topics',topics);
    await putRecord('workoutHistory',workoutHistory);
    syncMeta={revision:Number(record.revision),dirty:repaired || !Array.isArray(record.data.workoutHistory) || !Array.isArray(record.data.topics) || !record.data.topics.includes('Коньки'),lastSyncedAt:record.updatedAt||new Date().toISOString()};
    await putRecord('syncMeta',syncMeta);
    renderAll();
  }finally{applyingCloudData=false;}
  if(syncMeta.dirty)scheduleAutoSync();
}
async function uploadLocalRecord(baseRevision){
  const data={exercises,plans,topics,workoutHistory};
  const json=JSON.stringify(data);
  if(json.length>7.5*1024*1024) throw new Error('Данные занимают слишком много места для текущей версии синхронизации (лимит около 7,5 МБ). Уменьшите размер или число фотографий.');
  const result=await callSyncBridge('write',{baseRevision:Number(baseRevision),data});
  if(result && result.conflict) return {conflict:true,current:validateCloudRecord(result.current)};
  if(!result || result.ok!==true) throw new Error('Google Drive не подтвердил сохранение данных.');
  syncMeta={revision:Number(result.revision),dirty:false,lastSyncedAt:result.updatedAt||new Date().toISOString()};
  await putRecord('syncMeta',syncMeta);
  updateSyncUI();
  return {ok:true};
}
async function reconcileCloudRecord(record,token,depth=0){
  validateCloudRecord(record);
  const cloudHasData=Boolean(record.data);
  const hasLocal=localHasData();
  const knownRevision=Number(syncMeta.revision||0);
  const cloudRevision=Number(record.revision||0);
  const localDirty=Boolean(syncMeta.dirty);

  if(!cloudHasData){
    const uploaded=await uploadLocalRecord(cloudRevision);
    if(uploaded.conflict){
      if(depth>=2) throw new Error('Облако изменилось одновременно на другом устройстве. Повторите синхронизацию.');
      return reconcileCloudRecord(uploaded.current,token,depth+1);
    }
    return;
  }

  if(knownRevision===0 && !hasLocal){
    await applyCloudRecord(record);
    return;
  }

  const cloudChanged=cloudRevision!==knownRevision;
  if(knownRevision===0 && hasLocal){
    const useLocal=confirm('В Google Drive уже есть библиотека, и на этом устройстве тоже есть данные.\n\nOK — отправить данные этого устройства в облако (заменить облачную копию).\nОтмена — загрузить библиотеку из облака (заменить локальную копию).');
    if(useLocal){
      const uploaded=await uploadLocalRecord(cloudRevision);
      if(uploaded.conflict){
        if(depth>=2) throw new Error('Облако снова изменилось. Повторите синхронизацию.');
        return reconcileCloudRecord(uploaded.current,token,depth+1);
      }
    }else await applyCloudRecord(record);
    return;
  }

  if(!cloudChanged){
    if(localDirty){
      const uploaded=await uploadLocalRecord(cloudRevision);
      if(uploaded.conflict){
        if(depth>=2) throw new Error('Облако изменилось одновременно на другом устройстве. Повторите синхронизацию.');
        return reconcileCloudRecord(uploaded.current,token,depth+1);
      }
    }
    return;
  }

  if(!localDirty){
    await applyCloudRecord(record);
    return;
  }

  const keepLocal=confirm('Облачная библиотека изменилась на другом устройстве, и здесь тоже есть несинхронизированные изменения.\n\nOK — отправить локальную версию в облако, заменив облачные изменения.\nОтмена — загрузить облачную версию, заменив локальные изменения.');
  if(keepLocal){
    const uploaded=await uploadLocalRecord(cloudRevision);
    if(uploaded.conflict){
      if(depth>=2) throw new Error('Облако снова изменилось. Повторите синхронизацию.');
      return reconcileCloudRecord(uploaded.current,token,depth+1);
    }
  }else await applyCloudRecord(record);
}
async function syncNow(options={}){
  if(syncInProgress) return;
  if(!syncToken){
    if(!options.silent) alert('Сначала введите и сохраните SYNC_TOKEN из Google Apps Script.');
    return;
  }
  if(!navigator.onLine){
    if(!options.silent) toast('Нет подключения к интернету. Изменения останутся на устройстве.');
    return;
  }
  syncInProgress=true;
  updateSyncUI();
  try{
    const record=validateCloudRecord(await callSyncBridge('read'));
    await reconcileCloudRecord(record,syncToken);
    syncErrorMessage='';
    if($('syncStatus')) $('syncStatus').textContent='Синхронизация завершена.';
    updateSyncUI();
    if(!options.silent) toast('Синхронизация завершена');
  }catch(err){
    console.error('Google Drive sync error:',err);
    syncErrorMessage=err.message;
    if(!options.silent) alert('Не удалось синхронизировать данные: '+err.message);
  }finally{
    syncInProgress=false;
    updateSyncUI();
  }
}
async function downloadCloudNow(){
  if(!syncToken) return;
  syncInProgress=true; updateSyncUI();
  try{
    const record=validateCloudRecord(await callSyncBridge('read'));
    if(!record.data) throw new Error('В Google Drive пока нет данных.');
    if(localHasData() && !confirm('Заменить библиотеку и планы на этом устройстве данными из Google Drive?')) return;
    await applyCloudRecord(record);
    toast('Данные загружены из Google Drive');
  }catch(err){alert('Не удалось загрузить данные: '+err.message);}
  finally{syncInProgress=false;updateSyncUI();}
}
async function uploadCloudNow(){
  if(!syncToken) return;
  syncInProgress=true; updateSyncUI();
  try{
    const record=validateCloudRecord(await callSyncBridge('read'));
    const message=record.data ? 'Заменить текущую облачную библиотеку данными этого устройства?' : 'Загрузить библиотеку этого устройства в Google Drive?';
    if(!confirm(message)) return;
    const result=await uploadLocalRecord(Number(record.revision||0));
    if(result.conflict) throw new Error('Облако изменилось во время операции. Повторите попытку.');
    toast('Данные отправлены в Google Drive');
  }catch(err){alert('Не удалось отправить данные: '+err.message);}
  finally{syncInProgress=false;updateSyncUI();}
}
$('saveSyncTokenBtn').addEventListener('click',async()=>{
  const nextToken=$('syncTokenInput').value.trim();
  if(!nextToken){alert('Вставьте SYNC_TOKEN из журнала выполнения Apps Script.');return;}
  const changed=nextToken!==syncToken;
  syncErrorMessage='';
  syncToken=nextToken;
  localStorage.setItem('badminton-training-sync-token',syncToken);
  if(changed){syncMeta={revision:0,dirty:syncMeta.dirty,lastSyncedAt:null};await putRecord('syncMeta',syncMeta);}
  updateSyncUI();
  toast('Ключ сохранён только в этом браузере');
  await syncNow();
});
$('syncNowBtn').addEventListener('click',()=>syncNow());
$('downloadCloudBtn').addEventListener('click',downloadCloudNow);
$('uploadCloudBtn').addEventListener('click',uploadCloudNow);
window.addEventListener('online',()=>{if(syncToken)scheduleAutoSync();});

let deferredInstall=null;window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();deferredInstall=e;$('installBtn').classList.remove('hidden');});$('installBtn').onclick=async()=>{if(!deferredInstall)return;deferredInstall.prompt();await deferredInstall.userChoice;deferredInstall=null;$('installBtn').classList.add('hidden');};
(async()=>{
  fillTopics();fillCategorySelect('trainingCategory','Бадминтон');fillCategorySelect('workoutLogCategory','Бадминтон');if($('historyStatsAnchor')){const now=new Date();$('historyStatsAnchor').value=`${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;}
  syncToken=localStorage.getItem('badminton-training-sync-token')||'';
  db=await openDB();
  await loadAll();
  initSyncBridge();
  if('serviceWorker'in navigator){
    navigator.serviceWorker.register('./sw.js',{updateViaCache:'none'}).then(reg=>reg.update()).catch(()=>{});
  }
  if(syncToken) syncNow({silent:true});
})().catch(err=>{console.error(err);alert('Не удалось открыть локальную базу данных браузера.');});
