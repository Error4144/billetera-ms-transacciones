import { status } from '@grpc/grpc-js'
import type { INestMicroservice } from '@nestjs/common'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { todayIn } from '../src/grpc/validation'
import { startServer } from '../src/server'
import { connect, newUser, rejectsWith, resetDatabase, testPool, testSettings, type Client } from './helpers'

const settings=testSettings()
const date=todayIn(settings.timeZone)
let app:INestMicroservice
let api:Client & {close():void}
const pool=testPool(settings)
before(async()=>{await resetDatabase(settings);app=await startServer(settings,'127.0.0.1');api=connect(settings.grpcPort)})
after(async()=>{api?.close();await app?.close();await pool.end()})
async function fixture() {
  const user=newUser()
  const account=await api.CreateAccount({name:'Idempotencia',type:'ACCOUNT_TYPE_CHECKING',initialBalance:'0',color:'#112233'},user)
  const {categories}=await api.ListCategories({},user)
  const request={type:'MOVEMENT_TYPE_INCOME',accountId:account.id,categoryId:categories.find((c:any)=>c.type==='CATEGORY_TYPE_INCOME').id,amount:'700',date,description:'Prueba',idempotencyKey:randomUUID()}
  return {user,request,categories}
}
async function counts(user:string) {
  const {rows}=await pool.query(`SELECT
    (SELECT count(*)::int FROM movimientos WHERE usuario_id=$1) AS movements,
    (SELECT count(*)::int FROM claves_idempotencia WHERE usuario_id=$1) AS keys,
    (SELECT count(*)::int FROM outbox_eventos WHERE usuario_id=$1 AND tipo='MovimientoRegistrado') AS events`,[user])
  return rows[0]
}
test('concurrent identical requests return original result with one movement, key and outbox event',async()=>{
  const {user,request}=await fixture()
  const results=await Promise.all(Array.from({length:12},()=>api.CreateMovement(request,user,{'x-correlation-id':randomUUID()})))
  assert.equal(new Set(results.map(r=>r.id)).size,1)
  assert.deepEqual(results[0],results[11])
  assert.deepEqual(await counts(user),{movements:1,keys:1,events:1})
  const {rows}=await pool.query('SELECT solicitud_sha256,respuesta FROM claves_idempotencia WHERE usuario_id=$1',[user])
  assert.match(rows[0].solicitud_sha256,/^[a-f0-9]{64}$/)
  assert.equal(rows[0].respuesta.id,results[0].id)
})
test('normalization removes UUID case, whitespace, leading zeroes and irrelevant fields',async()=>{
  const {user,request}=await fixture()
  const original=await api.CreateMovement(request,user)
  const replay=await api.CreateMovement({...request,accountId:request.accountId.toUpperCase(),description:'  Prueba  ',amount:'000700',destinationId:randomUUID(),classification:'MICRO_EXPENSE_CLASSIFICATION_EXCLUDED'},user)
  assert.deepEqual(replay,original)
  assert.deepEqual(await counts(user),{movements:1,keys:1,events:1})
})
test('every relevant semantic change conflicts without misleading success or effects',async()=>{
  const {user,request,categories}=await fixture()
  await api.CreateMovement(request,user)
  for(const patch of [
    {amount:'999'}, {description:'Otra descripción'}, {date:'2026-01-01'}, {accountId:randomUUID()}, {categoryId:randomUUID()},
    {type:'MOVEMENT_TYPE_EXPENSE',categoryId:categories.find((c:any)=>c.type==='CATEGORY_TYPE_EXPENSE').id},
    {type:'MOVEMENT_TYPE_TRANSFER',destinationId:randomUUID()},
  ]) await rejectsWith(api.CreateMovement({...request,...patch},user),status.ALREADY_EXISTS,/IDEMPOTENCY_CONFLICT/)
  assert.deepEqual(await counts(user),{movements:1,keys:1,events:1})
})
test('concurrent different content under one key has exactly one winner',async()=>{
  const {user,request}=await fixture()
  const results=await Promise.allSettled([api.CreateMovement(request,user),api.CreateMovement({...request,amount:'999'},user)])
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  const rejected=results.find(r=>r.status==='rejected') as PromiseRejectedResult
  assert.equal(rejected.reason.code,status.ALREADY_EXISTS)
  assert.match(rejected.reason.details,/IDEMPOTENCY_CONFLICT/)
  assert.deepEqual(await counts(user),{movements:1,keys:1,events:1})
})
test('same key for different owners is independent; foreign accounts remain protected',async()=>{
  const a=await fixture(),b=await fixture()
  const first=await api.CreateMovement(a.request,a.user)
  const second=await api.CreateMovement({...b.request,idempotencyKey:a.request.idempotencyKey},b.user)
  assert.notEqual(first.id,second.id)
  await rejectsWith(api.CreateMovement({...b.request,accountId:a.request.accountId},b.user),status.INVALID_ARGUMENT,/cuenta activa/)
  assert.deepEqual(await counts(b.user),{movements:1,keys:1,events:1})
})
test('outbox failure rolls back movement and idempotency record; retry with same key succeeds',async()=>{
  const {user,request}=await fixture()
  await pool.query(`CREATE FUNCTION fail_idempotency_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic outbox failure'; END $$;
    CREATE TRIGGER fail_idempotency_test BEFORE INSERT ON outbox_eventos FOR EACH ROW EXECUTE FUNCTION fail_idempotency_test()`)
  try {await assert.rejects(api.CreateMovement(request,user));assert.deepEqual(await counts(user),{movements:0,keys:0,events:0})}
  finally {await pool.query('DROP TRIGGER fail_idempotency_test ON outbox_eventos; DROP FUNCTION fail_idempotency_test()')}
  await api.CreateMovement(request,user)
  assert.deepEqual(await counts(user),{movements:1,keys:1,events:1})
})
test('historical keys without fingerprint refuse replay and retain their original result',async()=>{
  const {user,request}=await fixture()
  const original=await api.CreateMovement(request,user)
  await pool.query('UPDATE claves_idempotencia SET solicitud_sha256=NULL WHERE usuario_id=$1',[user])
  await rejectsWith(api.CreateMovement(request,user),status.ALREADY_EXISTS,/IDEMPOTENCY_LEGACY_KEY/)
  const {rows}=await pool.query('SELECT respuesta,solicitud_sha256 FROM claves_idempotencia WHERE usuario_id=$1',[user])
  assert.equal(rows[0].respuesta.id,original.id)
  assert.equal(rows[0].solicitud_sha256,null)
  assert.deepEqual(await counts(user),{movements:1,keys:1,events:1})
})
