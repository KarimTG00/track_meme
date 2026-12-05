import { MongoClient } from 'mongodb';
import { config } from '../config.js';
import { log } from '../lib/logger.js';

let client;
let db;

export async function connectMongo() {
  if (db) return db;
  if (!config.mongo.uri) throw new Error('MONGODB_URI manquant dans .env');
  client = new MongoClient(config.mongo.uri, { serverSelectionTimeoutMS: 15_000 });
  await client.connect();
  db = client.db(config.mongo.db);
  log.info(`MongoDB connecté (base « ${db.databaseName} »)`);
  return db;
}

export async function closeMongo() {
  await client?.close();
  client = db = undefined;
}
