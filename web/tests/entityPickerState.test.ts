import {describe,expect,it} from 'bun:test'
import {filterEntityOptions,resolveEntityEnter,updateEntitySearch} from '../src/entityPickerState'

const options=[
  {value:'aster',label:'Aster'},
  {value:'birch',label:'Birch'},
  {value:'birchling',label:'Birchling'},
]

describe('entity picker search and keyboard selection',()=>{
  it('keeps the typed filter when replacing a selected option and Enter chooses its exact match',()=>{
    const search=updateEntitySearch('Birch',false)
    expect(search).toEqual({query:'Birch',model:''})
    const matches=filterEntityOptions(options,search.query)
    expect(matches.map(option=>option.value)).toEqual(['birch','birchling'])
    expect(resolveEntityEnter(matches,search.query,-1,undefined,false)?.value).toBe('birch')
  })

  it('uses the highlighted option on Enter and retains free text matching an option name',()=>{
    const partial=filterEntityOptions(options,updateEntitySearch('Bir',false).query)
    expect(resolveEntityEnter(partial,'Bir',1,undefined,false)?.value).toBe('birchling')

    const search=updateEntitySearch('Birch',true)
    const matches=filterEntityOptions(options,search.query)
    expect(search.model).toBe('Birch')
    expect(matches.map(option=>option.value)).toEqual(['birch','birchling'])
    expect(resolveEntityEnter(matches,search.query,-1,undefined,true)?.value).toBe('birch')

    const custom=updateEntitySearch('Unknown',true)
    expect(custom.model).toBe('Unknown')
    expect(resolveEntityEnter(filterEntityOptions(options,custom.query),custom.query,-1,undefined,true)).toBeUndefined()
  })
})
