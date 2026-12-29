import { fromHTML } from '../ui/tool-pill.js';
import { createScrollMotion } from '../core/motion.js';
import { taskStatusKey } from './client.js';
// Карточка разделяет выделение, раскрытие и запись состояния. Чтение и навигация не меняют revision.
export function initTasksWidget({ C, I, pill: toolkit, units: scaleUnits, onFrame, settings: settingsState, runtime: runtimeState, subscribe: subscribeSettings }) {
  const { h, ToolPill } = toolkit;
  const w = new ToolPill({ kind:'notes', cardW:430, cardH:500, page:'notes', icon:fromHTML('<svg viewBox="0 0 24 24"><rect x="5" y="3" width="14" height="18" rx="3" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 8h8M8 12h8M8 16h5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>') });
  w.leaveDelay = 600;
  const text = (key, params) => I.t('tasks.' + key, params);
  const setText = (node,value) => { if(node.textContent !== value) node.textContent = value; };
  const title = h('span','tp-title'), status = h('p','tasks-widget-status',{role:'status'});
  const tabs = h('div','tasks-widget-tabs',{role:'group'});
  const activeTab = h('button','',{type:'button'}), doneTab = h('button','',{type:'button'}); tabs.append(activeTab,doneTab);
  const viewport = h('div','tasks-widget-viewport'), list = h('div','tasks-widget-list');
  const navigation = h('div','tasks-widget-navigation');
  const chevronIcon = direction => fromHTML(`<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${direction==='up'?'m6 15 6-6 6 6':'m6 9 6 6 6-6'}"/></svg>`);
  const up = h('button','tasks-scroll-up',{type:'button',hidden:''},chevronIcon('up')), down = h('button','tasks-scroll-down',{type:'button',hidden:''},chevronIcon('down')); navigation.append(up,down); viewport.append(list,navigation);
  const empty = h('p','tasks-widget-empty');
  const edit = h('button','tp-btn tp-primary',{type:'button'}), retry = h('button','tp-btn tp-ghost',{type:'button'});
  w.card.append(h('div','tp-head',null,title),status,tabs,viewport,h('div','tp-actions',null,[edit,retry]));
  let cardBuilt = false;
  let compactCount = '';
  let compactPending = false;
  w.prepareCard = () => {
    cardBuilt = true;
    render();
  };
  let filter = false, selectedId = null, selectedRemoved = false, expandedId = null, armedId = null, armTimer = 0, revision = C.state.document.revision;
  const rows = new Map();
  const { cancel: cancelScroll, to: animateScroll, by: scrollBy } = createScrollMotion(list, scrollButtons);
  const cardReady = () => w.ok >= .99;
  function disarm() { clearTimeout(armTimer); armTimer=0; if(armedId===null)return; armedId=null; render(); }
  function scrollButtons() {
    const focused=document.activeElement;
    // Размер списка в начале раскрытия ещё не подходит для проверки переполнения.
    const canScroll = cardReady() && !empty.isConnected && list.clientHeight > 0;
    up.hidden = !canScroll || list.scrollTop <= 1;
    down.hidden = !canScroll || list.scrollTop + list.clientHeight >= list.scrollHeight - 1;
    if((focused===up&&up.hidden)||(focused===down&&down.hidden))(!up.hidden?up:!down.hidden?down:filter?doneTab:activeTab).focus({preventScroll:true});
  }
  function center(row) {
    cancelScroll();
    const top = row.root.offsetTop, bottom=top+row.main.offsetHeight;
    if(top < list.scrollTop || bottom > list.scrollTop+list.clientHeight) animateScroll(top-(list.clientHeight-row.main.offsetHeight)/2);
  }
  // Создаёт независимые действия строки по стабильному ID. Только повторный кружок вызывает save; название и шеврон меняют локальный выбор и раскрытие. Перед записью задача ищется в актуальном документе.
  function createRow(id) {
    const root=h('article','tasks-widget-row'), main=h('div','tasks-row-main');
    const number=h('span','tasks-row-number'), circle=h('button','tasks-row-circle',{type:'button'}), name=h('button','tasks-row-title',{type:'button'}), chevron=h('button','tasks-row-chevron',{type:'button'},chevronIcon('down'));
    const content=h('div','tasks-row-content'), body=h('p','tasks-widget-body'), dates=h('dl','tasks-widget-dates');
    const plannedLabel=h('dt'),planned=h('dd'),deadlineLabel=h('dt'),deadline=h('dd'); dates.append(plannedLabel,planned,deadlineLabel,deadline); content.append(body,dates); main.append(number,circle,name,chevron); root.append(main,content);
    content.id='task-content-'+id; chevron.setAttribute('aria-controls',content.id);
    const row={root,main,number,circle,name,chevron,content,body,plannedLabel,planned,deadlineLabel,deadline};
    name.dataset.taskId=id; name.addEventListener('click',()=>{ disarm(); selectedId=id; selectedRemoved=false; render(); center(row); });
    chevron.addEventListener('click',()=>{ disarm(); expandedId=expandedId===id?null:id; render(); center(row); });
    circle.addEventListener('click',()=>{
      cancelScroll();
      const note=C.state.document.notes.find(item=>item.id===id); if(!note||C.state.status!=='ready')return;
      if(armedId!==id) { disarm(); armedId=id; armTimer=setTimeout(disarm,5000); render(); return; }
      disarm(); C.setDone(id,!note.done).catch(()=>{});
    });
    return row;
  }
  function dateText(value) { return value?I.date(new Date(value),{year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}):text('notScheduled'); }
  // Переиспользует строки по ID и меняет только отличающееся содержимое, сохраняя фокус и прокрутку. Новая revision отменяет подтверждение; удалённая выбранная задача не подменяется соседней.
  function render() {
    if(revision!==C.state.document.revision) { cancelScroll(); revision=C.state.document.revision; clearTimeout(armTimer); armedId=null; }
    const focused = w.card.contains(document.activeElement) ? document.activeElement : null;
    const scrollTop = list.scrollTop;
    const confirmed = C.state.hasSnapshot !== false;
    const notes=C.state.document.notes.filter(note=>!note.trashed), pending=notes.filter(n=>!n.done).length;
    if(selectedId&&!notes.some(n=>n.id===selectedId)){selectedId=null;selectedRemoved=true;}
    const count = confirmed ? text('count', { count: I.number(pending) }) : text('label');
    if (count !== compactCount || (confirmed && !!pending) !== compactPending) {
      compactCount = count;
      compactPending = confirmed && !!pending;
      w.value.replaceChildren();
      if (compactPending) w.value.append(h('span', 'tasks-pending-dot', { 'aria-hidden': 'true' }));
      w.value.append(document.createTextNode(count));
      w.measure();
    }
    if (!cardBuilt) return;
    setText(title,text('label'));
    tabs.hidden = viewport.hidden = !confirmed;
    setText(activeTab,text('activeCount',{count:I.number(pending)})); setText(doneTab,text('completedCount',{count:I.number(notes.length-pending)}));
    activeTab.setAttribute('aria-pressed',String(!filter)); doneTab.setAttribute('aria-pressed',String(filter));
    setText(edit,text('openEditor')); setText(retry,text('retry'));
    let message = text(taskStatusKey(C, armedId));
    if(selectedRemoved)message=text('removed')+' '+message; setText(status,message);
    edit.hidden=retry.hidden=C.available === false; edit.disabled=!C.openEditorOffline&&C.state.status!=='ready';
    const visible=notes.filter(n=>n.done===filter), ids=new Set(visible.map(n=>n.id));
    for(const [id,row] of rows)if(!ids.has(id)){row.root.remove();rows.delete(id);}
    if(!notes.some(n=>n.id===expandedId))expandedId=null;
    empty.remove();
    visible.forEach((note,index)=>{
      let row=rows.get(note.id); if(!row){row=createRow(note.id);rows.set(note.id,row);}
      if(list.children[index]!==row.root)list.insertBefore(row.root,list.children[index]||null);
      setText(row.number,I.number(index+1)); setText(row.name,note.title); row.name.setAttribute('aria-pressed',String(selectedId===note.id));
      row.name.title=note.title; row.name.setAttribute('aria-label',text('selectedTitle',{title:note.title}));
      row.root.classList.toggle('is-selected',selectedId===note.id); row.root.classList.toggle('is-armed',armedId===note.id); row.root.classList.toggle('is-done',note.done);
      row.root.classList.toggle('is-expanded',expandedId===note.id);
      row.circle.disabled=C.state.status!=='ready'; setText(row.circle,note.done?'✓':'');
      row.circle.setAttribute('aria-label',text(armedId===note.id?(note.done?'confirmReopenTitle':'confirmCompleteTitle'):(note.done?'reopenTitle':'completeTitle'),{title:note.title}));
      row.circle.setAttribute('aria-pressed',String(armedId===note.id)); row.circle.title=row.circle.getAttribute('aria-label');
      row.content.hidden=expandedId!==note.id; row.chevron.setAttribute('aria-expanded',String(expandedId===note.id)); row.chevron.setAttribute('aria-label',text(expandedId===note.id?'collapseTitle':'expandTitle',{title:note.title}));
      const hasBody=!!note.body, hasDates=!!(note.planned||note.deadline);
      row.body.hidden=!hasBody&&hasDates; setText(row.body,note.body||text('noDescription'));
      row.plannedLabel.hidden=row.planned.hidden=!note.planned; row.deadlineLabel.hidden=row.deadline.hidden=!note.deadline;
      setText(row.plannedLabel,text('planned')); setText(row.deadlineLabel,text('deadline')); setText(row.planned,dateText(note.planned)); setText(row.deadline,dateText(note.deadline));
      row.content.querySelector('dl').hidden=!hasDates;
    });
    if(confirmed&&!visible.length){setText(empty,text(filter?'emptyCompleted':'emptyPending'));list.append(empty);}
    if (focused?.isConnected && document.activeElement === document.body && !focused.disabled) {
      focused.focus({ preventScroll: true });
      list.scrollTop = scrollTop;
    }
    if (focused && !focused.isConnected && document.activeElement === document.body) {
      (filter ? doneTab : activeTab).focus({ preventScroll: true });
    }
    up.setAttribute('aria-label',text('scrollUp'));down.setAttribute('aria-label',text('scrollDown'));
    scrollButtons();
  }
  function changeFilter(done){cancelScroll();disarm();filter=done;render();list.scrollTop=0;scrollButtons();}
  activeTab.addEventListener('click',()=>changeFilter(false));doneTab.addEventListener('click',()=>changeFilter(true));
  function step(direction){disarm();scrollBy(direction*42*scaleUnits.k*2);}
  up.addEventListener('click',()=>step(-1));down.addEventListener('click',()=>step(1));list.addEventListener('scroll',scrollButtons,{passive:true});
  if (typeof ResizeObserver === 'function') new ResizeObserver(scrollButtons).observe(list);
  w.card.addEventListener('mouseleave',disarm);
  list.addEventListener('pointerdown',cancelScroll);
  w.card.addEventListener('pointerdown',event=>{if(armedId&&event.target!==rows.get(armedId)?.circle)disarm();});
  edit.addEventListener('click',()=>{cancelScroll();disarm();C.launchEditor().catch(()=>{});}); retry.addEventListener('click',()=>{cancelScroll();disarm();C.refresh();});
  C.subscribe(render);I.subscribe(render);
  w.show(settingsState.notes);
  subscribeSettings(key => {
    if (key === 'notes' || key === null) w.show(settingsState.notes);
  });
  onFrame(dt=>{
    // Сокращается только прокручиваемый список: 88 единиц снизу и 32 сверху остаются свободны.
    const wasReady = cardReady();
    w.layout(dt, Math.max(300, window.innerHeight / scaleUnits.k - 120));
    if (wasReady !== cardReady()) scrollButtons();
    if(armedId&&(!w.shown||runtimeState.editing||(!w.hovered&&performance.now()>=w.until)))disarm();
  });
  if(new URLSearchParams(location.search).get('open')==='notes')w.hovered=true;
  return { widget: w };
}
