import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  SkillStore, buildSkillMarkdown, parseSkillContent, isValidSkillId, scopeMatches,
  buildSkillIndex, loadSkill, skillsForContext, walkMarkdown
} from '../.build/harness.mjs'

function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ensp-skill-manage-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const dir = path.join(base, 'skills')
  const source = path.join(base, 'source')
  fs.mkdirSync(source)
  return { dir, source, store: new SkillStore({ dir }) }
}

test('多行描述、引号、Windows 路径和嵌套字段不会变成额外的技能名或绑定目录', () => {
  const desc = '输入 "名称": 接口\nscope: D:\\other\nname: 不得改名'
  const md = buildSkillMarkdown('OSPF "邻居"', desc, '# 测试', ['D:\\network\\test'])
  assert.deepEqual(parseSkillContent(md), {
    name: 'OSPF "邻居"', description: desc, scope: ['D:\\network\\test'], body: '# 测试'
  })
  const parsed = parseSkillContent('---\nname: first\ndescription: >-\n  检查邻居\n  并生成报告\nmetadata:\n  name: nested\n  scope: D:/wrong\nscope:\n  - "D:\\network"\n  - D:/Lab\n---\n步骤')
  assert.equal(parsed.name, 'first')
  assert.equal(parsed.description, '检查邻居 并生成报告')
  assert.deepEqual(parsed.scope, ['D:\\network', 'D:/Lab'])
  assert.equal(scopeMatches(['D:/lab'], ['D:/lab/../outside']), false)
  assert.equal(scopeMatches(['/'], []), false)
})

test('长名称、重名后缀和 Windows 保留名都能保存并重启读回', (t) => {
  const { dir, store } = setup(t)
  const ids = ['a'.repeat(100), 'a'.repeat(100), 'NUL', 'com1'].map(name => store.save({ name, content: '正文' }).id)
  assert.equal(new Set(ids).size, 4)
  assert.ok(ids.every(id => isValidSkillId(id) && id.length <= 64))
  const reopened = new SkillStore({ dir })
  assert.ok(ids.every(id => reopened.get(id)?.content.includes('正文')))
})

test('目录中的 SKILL.md 是包入口，参考文档不注册，缺名称补齐时保留作用域', (t) => {
  const { store, source } = setup(t)
  const refs = path.join(source, 'references')
  fs.mkdirSync(refs)
  const main = path.join(source, 'SKILL.md')
  fs.writeFileSync(main, '---\nscope: D:/Lab\n---\n# 主技能')
  fs.writeFileSync(path.join(refs, 'commands.md'), '说明')
  assert.deepEqual(walkMarkdown(source), [main])
  const r = store.importFromPaths([source])
  assert.equal(r.created.length, 1)
  assert.deepEqual(r.created[0].scope, ['D:/Lab'])
  assert.equal(r.created[0].enabled, false)
  store.list().find(s => s.id === r.created[0].id).scope.push('污染')
  assert.deepEqual(store.list().find(s => s.id === r.created[0].id).scope, ['D:/Lab'])
})

test('编辑导入的技能只更新指定字段，保留许可证、嵌套元数据和绑定目录', (t) => {
  const { source, store } = setup(t)
  const src = path.join(source, 'SKILL.md')
  fs.writeFileSync(src, '---\nname: lab\ndescription: >\n  旧的描述\nscope: D:/old\nlicense: MIT\nmetadata:\n  name: 作者\n  version: 2\n---\n# 旧正文')
  const { id } = store.importFromPaths([src]).created[0]
  const updated = store.save({ id, name: '新名称', description: '新描述', content: '# 新正文' })
  assert.match(updated.content, /license: MIT\nmetadata:\n  name: 作者\n  version: 2/)
  assert.doesNotMatch(updated.content, /旧的描述|旧正文/)
  assert.equal(updated.name, '新名称')
  assert.equal(updated.description, '新描述')
  assert.deepEqual(updated.scope, ['D:/old'])
})

test('同名不同正文可以共存，删除前一个后重复导入仍能识别已有内容', (t) => {
  const { store, source } = setup(t)
  const file = path.join(source, 'import.md')
  const first = buildSkillMarkdown('daily-check', '', '第一个版本')
  const second = buildSkillMarkdown('daily-check', '', '第二个版本')
  fs.writeFileSync(file, first)
  const one = store.importFromPaths([file]).created[0]
  fs.writeFileSync(file, second)
  const two = store.importFromPaths([file]).created[0]
  store.remove(one.id)
  fs.writeFileSync(file, '\uFEFF' + second.replace(/\n/g, '\r\n'))
  const again = store.importFromPaths([file])
  assert.equal(again.created.length, 0)
  assert.ok(again.skipped[0].includes(two.id))
})

test('空正文、非 UTF-8 和超长技能文件明确跳过，不影响同批合法文件', (t) => {
  const { store, source } = setup(t)
  fs.writeFileSync(path.join(source, 'empty.md'), '---\nname: empty\n---\n')
  fs.writeFileSync(path.join(source, 'binary.md'), Buffer.from([0xff, 0x12, 0x00]))
  fs.writeFileSync(path.join(source, 'huge.md'), 'a'.repeat(2 * 1024 * 1024 + 1))
  fs.writeFileSync(path.join(source, 'valid.md'), '# 可用')
  const r = store.importFromPaths([source])
  assert.equal(r.created.length, 1)
  assert.equal(r.skipped.length, 3)
})

test('写入元数据失败时还原编辑、删除、新建和批量导入前的磁盘与启用状态', (t) => {
  const { dir, store, source } = setup(t)
  const original = store.save({ name: 'old', content: '旧的正文' })
  store.setOneEnabled(original.id, true)
  const files = fs.readdirSync(dir)
  const meta = fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')
  fs.writeFileSync(path.join(source, 'a.md'), '正文一')
  fs.writeFileSync(path.join(source, 'b.md'), '正文二')
  store.persistMeta = () => { throw Error('模拟磁盘失败') }
  for (const op of [
    () => store.save({ id: original.id, name: 'changed', content: '变更后的正文' }),
    () => store.remove(original.id),
    () => store.save({ name: 'new', content: '新建' }),
    () => store.importFromPaths([source]),
    () => store.setOneEnabled(original.id, false)
  ]) {
    assert.throws(op, /模拟磁盘失败/)
    assert.deepEqual(fs.readdirSync(dir), files)
    assert.equal(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'), meta)
    assert.equal(store.get(original.id).content, original.content)
    assert.equal(store.get(original.id).enabled, true)
  }
  assert.equal(new SkillStore({ dir }).get(original.id).enabled, true)
})

test('同名技能按 ID 精确加载，禁用和绑定范围不匹配的技能不可按 ID 绕过', async (t) => {
  const { store } = setup(t)
  const first = store.save({ name: 'OSPF', content: '第一份' })
  const second = store.save({ name: 'ospf', content: '第二份', scope: ['D:/Lab'] })
  store.setOneEnabled(first.id, true)
  store.setOneEnabled(second.id, true)
  const ctx = { skills: () => skillsForContext(store.enabledContents(), ['D:/Lab/1']) }
  const args = { name: 'id:' + second.id }
  const result = await loadSkill.handler({ name: 'ospf' }, ctx)
  assert.equal(result.error.code, 'AMBIGUOUS')
  assert.ok(buildSkillIndex(ctx.skills()).includes(args.name))
  assert.ok((await loadSkill.handler(args, ctx)).data.content.includes('第二份'))
  const outside = { skills: () => skillsForContext(store.enabledContents(), ['D:/Other']) }
  assert.equal((await loadSkill.handler(args, outside)).error.code, 'NOT_FOUND')
  store.setOneEnabled(second.id, false)
  assert.equal((await loadSkill.handler(args, ctx)).error.code, 'NOT_FOUND')
})
