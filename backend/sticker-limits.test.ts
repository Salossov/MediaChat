import {expect,test} from 'bun:test'
import {stickerDelays,stickerFrameSize} from './sticker-limits'

test('60 fps stays in sync for 30 seconds, including millisecond rounding',()=>{
  const delays=stickerDelays(Array(1800).fill(1000/60))!
  expect(delays.reduce((sum,n)=>sum+n,0)).toBe(30000)
  expect(new Set(delays)).toEqual(new Set([16,17]))
  expect(stickerDelays(delays)).toEqual(delays)
  expect(stickerDelays(Array(1801).fill(17))).toBeNull()
  expect(stickerDelays(Array(1800).fill(16))).toBeNull()
  expect(stickerDelays([1000/61,1000/61])).toBeNull()
  expect(stickerDelays([16,17])).toEqual([16,17])
  expect(stickerDelays([15000,15002])).toBeNull()
  expect(stickerDelays([29991,10])).toBeNull()
  expect(stickerDelays([NaN,17])).toBeNull()
})

test('only downscales the game copy to fit one bounded atlas',()=>{
  expect(stickerFrameSize(512,256,120)).toEqual({width:128,height:64})
  expect(stickerFrameSize(512,512,1800)).toEqual({width:34,height:34})
  expect(stickerFrameSize(8,4,1800)).toEqual({width:8,height:4})
})
