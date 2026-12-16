import { createBrowserHost } from './browser';
import { installHost } from './facade';

installHost(createBrowserHost());
