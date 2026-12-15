import {captureClaim} from './app/core/claim';
import { captureGuestLink } from './app/core/guest-link';
import { bootstrapApplication } from '@angular/platform-browser';
import { appConfig } from './app/app.config';
import { App } from './app/app';

captureGuestLink();
captureClaim();
bootstrapApplication(App, appConfig)
  .catch((err) => console.error(err));
