import { createBrowserHost } from '../src/host/browser';
import { installHost } from '../src/host/facade';
import { dispatchAdapterTransport } from './adapter-transport';

installHost(createBrowserHost(dispatchAdapterTransport));
