const BOYKOV_VISITS_SHEET_ID = 723255987;
const BOYKOV_VISITS_IMPORT_URL = 'https://boykov-services.ru/hooks/technical/visits/import/';
const BOYKOV_VISITS_MONTHS = [
  ['январь','янв'], ['февраль','фев'], ['март','мар'], ['апрель','апр'],
  ['май'], ['июнь','июн'], ['июль','июл'], ['август','авг'],
  ['сентябрь','сент'], ['октябрь','окт'], ['ноябрь','ноя'], ['декабрь','дек']
];
const BOYKOV_VISITS_FIELDS = [
  'код','кодобъекта','город','электрики','объект','наименованиеобъекта','адрес','статусобслуживания',
  'комментарийтехотдел','комментарии','комментарий','комментарииирины'
];

function boykovVisitsPushNow() {
  const lock=LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const config=boykovVisitsConfig_();
    const workbook=SpreadsheetApp.openById(config.spreadsheetId);
    const sheet=workbook.getSheets().find(item=>item.getSheetId()===BOYKOV_VISITS_SHEET_ID);
    if (!sheet) throw new Error('В указанной таблице не найдена вкладка с gid 723255987.');
    const grid=boykovVisitsRead_(sheet);
    const parts=boykovVisitsParts_(grid.rows,grid.fills);
    const runId=Utilities.getUuid();
    boykovVisitsPost_(config.token,'start',{
      runId:runId,spreadsheetId:workbook.getId(),sheetId:sheet.getSheetId(),
      expectedParts:parts.length,expectedRows:grid.rows.length,width:grid.rows[0].length
    });
    parts.forEach((part,index)=>boykovVisitsPost_(config.token,'chunk',{
      runId:runId,index:index,rows:part.rows,fills:part.fills
    }));
    const result=boykovVisitsPost_(config.token,'commit',{runId:runId});
    console.log('BOYKOV_VISITS_IMPORT_OK: строк='+result.rows+', снимок='+result.capturedAt);
  } finally {
    lock.releaseLock();
  }
}

function setupBoykovVisitsPush() {
  boykovVisitsConfig_();
  const exists=ScriptApp.getProjectTriggers().some(trigger=>trigger.getHandlerFunction()==='boykovVisitsPushNow');
  if (!exists) ScriptApp.newTrigger('boykovVisitsPushNow').timeBased().everyMinutes(30).create();
  console.log('BOYKOV_VISITS_TIMER_OK');
}

function boykovVisitsConfig_() {
  const props=PropertiesService.getScriptProperties();
  const spreadsheetId=String(props.getProperty('BOYKOV_VISITS_SOURCE_SPREADSHEET_ID')||'').trim();
  const token=String(props.getProperty('BOYKOV_VISITS_SOURCE_TOKEN')||'').trim();
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(spreadsheetId) || token.length<32)
    throw new Error('Задайте BOYKOV_VISITS_SOURCE_SPREADSHEET_ID и BOYKOV_VISITS_SOURCE_TOKEN в свойствах скрипта.');
  return {spreadsheetId:spreadsheetId,token:token};
}

function boykovVisitsRead_(sheet) {
  const height=sheet.getLastRow(), width=sheet.getLastColumn();
  if (height<2 || height>25000 || width<1 || width>80) throw new Error('Некорректный размер листа.');
  const range=sheet.getRange(1,1,height,width);
  const rows=range.getDisplayValues();
  const headers=rows.slice(0,30).map(row=>row.map(cell=>cell.trim().toLowerCase().replace(/[^а-яёa-z0-9]/g,'')));
  const header=headers.find(row=>row.includes('код')||row.includes('кодобъекта'));
  if (!header || !header.includes('город') || !header.includes('электрики') ||
      !header.some(key=>['комментарий','комментарии','комментарийтехотдел','комментарииирины'].includes(key)))
    throw new Error('В указанном листе нет заголовков реестра ТО.');
  if (!header.includes('статусобслуживания'))
    throw new Error('В указанном листе отсутствует столбец «Статус обслуживания».');
  const months=new Set(BOYKOV_VISITS_MONTHS.flat());
  if (!BOYKOV_VISITS_MONTHS.some(aliases=>aliases.some(key=>header.includes(key))))
    throw new Error('В указанном листе не найдены колонки месяцев.');
  const columns=header.map((key,index)=>({key:key,index:index}))
    .filter(column=>months.has(column.key)||BOYKOV_VISITS_FIELDS.includes(column.key));
  const fills=range.getBackgrounds();
  return {
    rows:rows.map(row=>columns.map(column=>row[column.index])),
    fills:fills.map(row=>columns.map(column=>months.has(column.key)?row[column.index]:'#ffffff'))
  };
}

function boykovVisitsParts_(rows,fills) {
  const parts=[];
  let part={rows:[],fills:[]}, chars=0;
  rows.forEach((row,index)=>{
    const size=JSON.stringify(row).length+JSON.stringify(fills[index]).length+2;
    if (size>450000) throw new Error('Слишком длинная строка реестра.');
    if (part.rows.length>=100 || chars+size>450000) {
      parts.push(part);
      part={rows:[],fills:[]};
      chars=0;
    }
    part.rows.push(row);
    part.fills.push(fills[index]);
    chars+=size;
  });
  if (part.rows.length) parts.push(part);
  return parts;
}

function boykovVisitsPost_(token,action,body) {
  for (let attempt=0;attempt<3;attempt++) {
    const response=UrlFetchApp.fetch(BOYKOV_VISITS_IMPORT_URL+action,{
      method:'post',contentType:'application/json',headers:{Authorization:'Bearer '+token},
      payload:JSON.stringify(body),muteHttpExceptions:true,followRedirects:false
    });
    const status=response.getResponseCode();
    if (status>=200 && status<300) return JSON.parse(response.getContentText());
    if ((status!==429 && status<500) || attempt===2)
      throw new Error('Импорт объездов '+action+': HTTP '+status+' '+response.getContentText().slice(0,220));
    Utilities.sleep((attempt+1)*2000);
  }
}
