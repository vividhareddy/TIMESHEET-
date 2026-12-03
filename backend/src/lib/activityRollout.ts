import mongoose from 'mongoose';
import { config } from '../config.js';

let schemaVerified = false;
export const markActivitySchemaVerified = () => { schemaVerified = true; };

export const activitiesEnabled = () =>
  (process.env.TIMESHEET_ACTIVITIES_ENABLED !== '0' && schemaVerified && mongoose.connection.readyState === 1)
  || (process.env.NODE_ENV === 'test' && process.env.TIMESHEET_ACTIVITY_PREVIEW === '1'
  && /^mongodb:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(config.mongo.uri));
