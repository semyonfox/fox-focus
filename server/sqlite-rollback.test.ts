import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { rollbackOpenTransaction } from './db-perf.ts';

test('an already-ended transaction does not need another rollback', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)');
  db.exec('BEGIN');
  db.prepare('INSERT INTO notes (body) VALUES (?)').run('kept');
  db.exec('COMMIT');
  rollbackOpenTransaction(db, new Error('after commit'));
  assert.equal(db.isTransaction, false);
  const row = db.prepare('SELECT body FROM notes').get() as { body: string };
  assert.equal(row.body, 'kept');
  db.close();
});

test('an open transaction rolls back and leaves the connection idle', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)');
  db.exec('BEGIN');
  db.prepare('INSERT INTO notes (body) VALUES (?)').run('lost');
  rollbackOpenTransaction(db, new Error('write failed'));
  assert.equal(db.isTransaction, false);
  const row = db.prepare('SELECT COUNT(*) AS total FROM notes').get() as { total: number };
  assert.equal(row.total, 0);
  db.close();
});

test('a rollback that fails while a transaction is open keeps the original error and closes the connection', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('BEGIN');
  const original = new Error('write failed');
  db.exec = () => { throw new Error('disk I/O error'); };
  assert.throws(() => rollbackOpenTransaction(db, original), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.message, 'SQLite rollback failed');
    assert.equal(error.errors[0], original);
    assert.match(String(error.errors[1]), /disk I\/O error/);
    return true;
  });
  assert.equal(db.isOpen, false);
});

test('a closed database does not hide the operation that was in progress', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('BEGIN');
  db.close();
  const original = new Error('write failed');
  assert.throws(() => rollbackOpenTransaction(db, original), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors[0], original);
    return true;
  });
});
