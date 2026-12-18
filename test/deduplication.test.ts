import assert from 'node:assert';
import { DeduplicationService } from '../src/services/deduplicator.js';
import { RawComment } from '../src/types.js';

const deduplicator = new DeduplicationService();

console.log('🧪 Запуск тестов DeduplicationService...');

// -------------------------------------------------------------
// ТЕСТ 1: cleanText, Unicode NFC, буква ё -> е, знаки препинания
// -------------------------------------------------------------
console.log('\n--- ТЕСТ 1: cleanText, Unicode NFC, ё -> е, знаки препинания (Defect 4.1 & 4.2) ---');

assert.strictEqual(deduplicator.cleanText('Участвуём!'), 'участвуем', 'Буква ё должна заменяться на е, ! удаляться');
assert.strictEqual(deduplicator.cleanText('  ЁЛКА  '), 'елка', 'Буква Ё в верхнем регистре должна преобразовываться в е');
assert.strictEqual(deduplicator.cleanText('—«Участвую»…'), 'участвую', 'Кавычки «», тире — и многоточие … должны очищаться');
assert.strictEqual(deduplicator.cleanText('“Победа”'), 'победа', 'Типографские кавычки “” должны очищаться');
assert.strictEqual(deduplicator.cleanText('\u200Bучаствую\uFEFF'), 'участвую', 'Zero-width пробелы должны удаляться');
assert.strictEqual(deduplicator.cleanText('+'), '+', 'Одиночный символ + должен сохраняться');

console.log('✅ ТЕСТ 1 пройден: cleanText корректно обрабатывает NFC, ё->е, знаки препинания и невидимые символы');

// -------------------------------------------------------------
// ТЕСТ 2: Оригинальный тест многострочного списка (strict exact mode)
// -------------------------------------------------------------
console.log('\n--- ТЕСТ 2: Строгий режим для списка кодовых слов ---');

const mockComments: RawComment[] = [
  {
    userId: 'user_1',
    username: 'Иван',
    profileUrl: 'https://vk.com/id1',
    commentText: 'Easy', // Совпадает со строкой 1
    createdAt: new Date('2026-11-01T10:00:00Z'),
  },
  {
    userId: 'user_2',
    username: 'Анна',
    profileUrl: 'https://vk.com/id2',
    commentText: 'Участвую!', // Совпадает со строкой 2 (со знаком !)
    createdAt: new Date('2026-11-01T10:05:00Z'),
  },
  {
    userId: 'user_3',
    username: 'Сергей',
    profileUrl: 'https://vk.com/id3',
    commentText: '+', // Совпадает со строкой 3
    createdAt: new Date('2026-11-01T10:02:00Z'),
  },
  {
    userId: 'user_4',
    username: 'Ольга',
    profileUrl: 'https://vk.com/id4',
    commentText: 'Easy и лишний текст тут', // Лишний текст!
    createdAt: new Date('2026-11-01T10:03:00Z'),
  },
  {
    userId: 'user_5',
    username: 'Павел',
    profileUrl: 'https://vk.com/id5',
    commentText: 'Привет, отличный розыгрыш', // Вообще нет слов из списка
    createdAt: new Date('2026-11-01T10:04:00Z'),
  },
];

const multilineInput = `Easy\nУчаствую\n+`;
const keywordsList = multilineInput.split('\n').map((l) => l.trim()).filter(Boolean);

const resExact = deduplicator.processComments(mockComments, 'first_wins', false, keywordsList, 'exact');

assert.strictEqual(resExact.participants.length, 3, 'Должно быть 3 валидных участника');
assert.strictEqual(resExact.duplicates.length, 2, 'Должно быть 2 исключенных');
console.log('✅ ТЕСТ 2 пройден: строгий режим списка слов работает корректно');

// -------------------------------------------------------------
// ТЕСТ 3: Сопоставление буквы ё / е в ключевых словах (Defect 4.1)
// -------------------------------------------------------------
console.log('\n--- ТЕСТ 3: Эквивалентность букв "ё" и "е" при поиске ---');

const yoComments: RawComment[] = [
  {
    userId: 'yo_user_1',
    username: 'UserЁ',
    profileUrl: 'https://vk.com/yo1',
    commentText: 'участвуём', // автор написал через ё
    createdAt: new Date('2026-11-01T10:00:00Z'),
  },
  {
    userId: 'yo_user_2',
    username: 'UserE',
    profileUrl: 'https://vk.com/yo2',
    commentText: 'участвуем', // автор написал через е
    createdAt: new Date('2026-11-01T10:01:00Z'),
  },
  {
    userId: 'yo_user_3',
    username: 'UserCaps',
    profileUrl: 'https://vk.com/yo3',
    commentText: 'УЧАСТВУЁМ!', // CAPS + ё + восклицательный знак
    createdAt: new Date('2026-11-01T10:02:00Z'),
  },
  {
    userId: 'yo_user_4',
    username: 'UserOther',
    profileUrl: 'https://vk.com/yo4',
    commentText: 'совсем другой текст',
    createdAt: new Date('2026-11-01T10:03:00Z'),
  },
];

// Ключевое слово задано через "е": "участвуем"
const resYo = deduplicator.processComments(yoComments, 'first_wins', false, ['участвуем'], 'exact');

assert.strictEqual(resYo.participants.length, 3, 'Все 3 комментария с "е" и "ё" должны совпасть с "участвуем"');
assert.strictEqual(resYo.duplicates.length, 1, 'Только UserOther должен быть исключен');
console.log('✅ ТЕСТ 3 пройден: "участвуем" и "участвуём" взаимно распознаются');

// -------------------------------------------------------------
// ТЕСТ 4: Честные границы слов в мягком режиме 'contains' (Defect 4.2)
// -------------------------------------------------------------
console.log('\n--- ТЕСТ 4: Границы слов (Unicode word boundaries) в режиме contains ---');

const boundaryComments: RawComment[] = [
  {
    userId: 'b_1',
    username: 'Колесо',
    profileUrl: 'https://vk.com/b1',
    commentText: 'крутится колесо', // содержит подстроку "лес", но это НЕ отдельное слово!
    createdAt: new Date('2026-11-01T10:00:00Z'),
  },
  {
    userId: 'b_2',
    username: 'Лесник',
    profileUrl: 'https://vk.com/b2',
    commentText: 'гуляю в лесу, люблю лес!', // содержит отдельное слово "лес"
    createdAt: new Date('2026-11-01T10:01:00Z'),
  },
  {
    userId: 'b_3',
    username: 'Лесной',
    profileUrl: 'https://vk.com/b3',
    commentText: 'лес и река', // содержит отдельное слово "лес"
    createdAt: new Date('2026-11-01T10:02:00Z'),
  },
];

const resBoundary = deduplicator.processComments(boundaryComments, 'first_wins', false, ['лес'], 'contains');

assert.strictEqual(resBoundary.participants.length, 2, 'Только комментарии с отдельным словом "лес" должны пройти');
assert.strictEqual(resBoundary.duplicates.length, 1, '"колесо" не должно матчиться на ключевое слово "лес"');
assert.strictEqual(resBoundary.duplicates[0].userId, 'b_1', 'Пользователь "Колесо" должен быть исключен');
console.log('✅ ТЕСТ 4 пройден: подстрока "колесо" не совпадает со словом "лес" благодаря Unicode word boundaries');

// -------------------------------------------------------------
// ТЕСТ 5: Эквивалентность межсловных дефисов/тире ("Иван-поле" == "Иван поле")
// -------------------------------------------------------------
console.log('\n--- ТЕСТ 5: Межсловные дефисы и переносы строк ("Иван-поле" <-> "Иван поле") ---');

assert.strictEqual(deduplicator.cleanText('Иван-поле!'), 'иван поле');
assert.strictEqual(deduplicator.cleanText('Иван — Поле'), 'иван поле');

const hyphenComments: RawComment[] = [
  {
    userId: 'h_1',
    username: 'UserHyphen',
    profileUrl: 'https://youtube.com/@h1',
    commentText: 'Иван-поле',
    createdAt: new Date('2026-12-02T10:00:00Z'),
  },
  {
    userId: 'h_2',
    username: 'UserSpace',
    profileUrl: 'https://youtube.com/@h2',
    commentText: 'Благодарю.\nИван-поле.',
    createdAt: new Date('2026-12-02T10:01:00Z'),
  },
  {
    userId: 'h_3',
    username: 'UserNewline',
    profileUrl: 'https://youtube.com/@h3',
    commentText: 'Спасибо! Иван\nПоле',
    createdAt: new Date('2026-12-02T10:02:00Z'),
  },
];

const resHyphenExact = deduplicator.processComments(hyphenComments, 'first_wins', false, ['Иван поле'], 'exact');
assert.strictEqual(resHyphenExact.participants.length, 1, 'В строгом режиме "Иван-поле" должен совпадать с "Иван поле"');

const resHyphenContains = deduplicator.processComments(hyphenComments, 'first_wins', false, ['Иван поле'], 'contains');
assert.strictEqual(resHyphenContains.participants.length, 3, 'В режиме contains должны пройти и "Иван-поле", и "Иван\\nПоле"');

const resHyphenReverse = deduplicator.processComments(
  [{ userId: 'h_4', username: 'Reverse', profileUrl: 'https://youtube.com/@h4', commentText: 'Отлично, Иван поле!', createdAt: new Date() }],
  'first_wins',
  false,
  ['иван-поле'],
  'contains'
);
assert.strictEqual(resHyphenReverse.participants.length, 1, 'Ключевое слово "иван-поле" должно находить "Иван поле"');

console.log('✅ ТЕСТ 5 пройден: дефисы, тире и переносы строк внутри фраз корректно сопоставляются');

// -------------------------------------------------------------
// ТЕСТ 6: DD-1..DD-4 (дисквалификация только по eligible, спецсимволы, ZWJ эмодзи, порядок номеров)
// -------------------------------------------------------------
console.log('\n--- ТЕСТ 6: DD-1..DD-4 (фильтрация, эмодзи и хронологическая нумерация) ---');

// DD-1: 1 оффтоп-коммент (раньше) + 1 валидный коммент ("Участвую") — НЕ должен дисквалифицироваться!
const dd1Comments: RawComment[] = [
  {
    userId: 'u_offtopic_plus_valid',
    username: 'Алиса',
    profileUrl: 'https://vk.com/alice',
    commentText: 'Крутой ролик!', // Не содержит слово, время 10:00
    createdAt: new Date('2026-12-01T10:00:00Z'),
  },
  {
    userId: 'u_valid_earlier',
    username: 'Борис',
    profileUrl: 'https://vk.com/boris',
    commentText: 'Участвую', // Содержит слово, время 10:05
    createdAt: new Date('2026-12-01T10:05:00Z'),
  },
  {
    userId: 'u_offtopic_plus_valid',
    username: 'Алиса',
    profileUrl: 'https://vk.com/alice',
    commentText: 'Участвую', // Содержит слово, время 10:10
    createdAt: new Date('2026-12-01T10:10:00Z'),
  },
];

const resDD1Disq = deduplicator.processComments(dd1Comments, 'disqualify', false, ['Участвую'], 'exact');
assert.strictEqual(resDD1Disq.participants.length, 2, 'Алиса не должна дисквалифицироваться за коммент без кодового слова');
assert.strictEqual(resDD1Disq.duplicates.length, 0, 'У Алисы только 1 подходящий комментарий');
// DD-4: Борис (10:05) должен получить №1, а Алиса (первый валидный в 10:10) — №2!
assert.strictEqual(resDD1Disq.participants[0].username, 'Борис');
assert.strictEqual(resDD1Disq.participants[0].number, 1);
assert.strictEqual(resDD1Disq.participants[1].username, 'Алиса');
assert.strictEqual(resDD1Disq.participants[1].number, 2);

// DD-2: Ключевые слова из одних знаков ("---", "#") не должны молча отключать фильтр
const symbolComments: RawComment[] = [
  { userId: 's1', username: 'U1', profileUrl: '', commentText: '---', createdAt: new Date('2026-12-01T10:00:00Z') },
  { userId: 's2', username: 'U2', profileUrl: '', commentText: 'просто текст', createdAt: new Date('2026-12-01T10:01:00Z') },
];
const resSym = deduplicator.processComments(symbolComments, 'first_wins', false, ['---'], 'exact');
assert.strictEqual(resSym.participants.length, 1, 'Фильтр "---" должен оставить только "---"');
assert.strictEqual(resSym.duplicates.length, 1);

// DD-3: Составное эмодзи с ZWJ (\u200D) не должно разрываться
assert.ok(deduplicator.cleanText('👨‍👩‍👧 Иван-поле!').includes('👨‍👩‍👧'), 'ZWJ-эмодзи должно сохраняться');

// DD-4: Безопасная сортировка при Invalid Date
const nanDateComments: RawComment[] = [
  { userId: 'n1', username: 'BadDate', profileUrl: '', commentText: 'ок', createdAt: new Date('invalid') },
  { userId: 'n2', username: 'GoodDate', profileUrl: '', commentText: 'ок', createdAt: new Date('2026-12-01T10:00:00Z') },
];
const resNaN = deduplicator.processComments(nanDateComments, 'first_wins');
assert.strictEqual(resNaN.participants[0].username, 'GoodDate', 'Корректная дата должна идти раньше Invalid Date');

console.log('✅ ТЕСТ 6 пройден: DD-1..DD-4 работают безупречно');

// -------------------------------------------------------------
// ТЕСТ 7: Дедупликация одинаковых commentId и \u2060 / \u00AD
// -------------------------------------------------------------
console.log('\n--- ТЕСТ 7: Дедупликация по commentId и удаление \\u2060 / \\u00AD ---');

assert.strictEqual(deduplicator.cleanText('Иван\u2060 \u00ADполе'), 'иван поле');

const dupIdComments: RawComment[] = [
  {
    userId: 'u_dup_id',
    username: 'Честный',
    profileUrl: 'https://vk.com/honest',
    commentText: 'Участвую',
    createdAt: new Date('2026-12-01T10:00:00Z'),
    commentId: '999',
  },
  {
    userId: 'u_dup_id',
    username: 'Честный',
    profileUrl: 'https://vk.com/honest',
    commentText: 'Участвую',
    createdAt: new Date('2026-12-01T10:00:00Z'),
    commentId: '999',
  },
];
const resDupId = deduplicator.processComments(dupIdComments, 'disqualify', false, ['Участвую'], 'exact');
assert.strictEqual(resDupId.participants.length, 1, 'Повтор одного commentId не должен дисквалифицировать честного участника');
assert.strictEqual(resDupId.duplicates.length, 0, 'Повтор одного commentId не должен попадать в дубли');

console.log('✅ ТЕСТ 7 пройден: одинаковые commentId не приводят к ложной дисквалификации');

console.log('\n🎉 ВСЕ ТЕСТЫ DeduplicationService УСПЕШНО ПРОЙДЕНЫ!');
