import {captureClaim} from './app/core/claim';
import { bootstrapApplication } from '@angular/platform-browser';
import { appConfig } from './app/app.config';
import { App } from './app/app';

captureClaim();
bootstrapApplication(App, appConfig)
  .catch((err) => console.error(err));
