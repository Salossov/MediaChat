export type EntityPickerOption={value:string,label:string,detail?:string}

export function updateEntitySearch(value:string,freeText:boolean){
  return {query:value,model:freeText?value:''}
}

export function filterEntityOptions<T extends EntityPickerOption>(options:readonly T[],query:string){
  const term=query.trim().toLocaleLowerCase('ru')
  return term?options.filter(item=>(item.label+' '+(item.detail??'')).toLocaleLowerCase('ru').includes(term)):[...options]
}

export function resolveEntityEnter<T extends EntityPickerOption>(matches:readonly T[],query:string,active:number,selected:T|undefined,freeText:boolean){
  const exact=matches.find(item=>item.label.trim().toLocaleLowerCase('ru')===query.trim().toLocaleLowerCase('ru'))
  return active>=0?matches[active]:exact??selected??(freeText?undefined:matches[0])
}
