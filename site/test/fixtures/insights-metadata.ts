import type { App, Patch } from '../../src/data/types';

export const insightsFixtureApps: App[] = [
  {
    id: 'example-reader',
    name: 'Example Reader',
    packageName: 'com.example.reader',
    apkFileType: 'APK',
    appIconColor: '#123456',
    targets: [
      {
        version: '2.0.0',
        versionCodes: null,
        isExperimental: false,
        minSdk: 23,
        description: null,
      },
      {
        version: '3.0.0',
        versionCodes: {
          arm64: 301,
          base: 300,
        },
        isExperimental: false,
        minSdk: 26,
        description: null,
      },
    ],
    supportedVersions: ['2.0.0', '3.0.0'],
    latestSupportedVersion: '3.0.0',
    minSdk: 23,
    signatures: null,
    patchCount: 1,
    playStoreUrl:
      'https://play.google.com/store/apps/details?id=com.example.reader',
    docsUrl: '/apps/example-reader',
  },
];

export const insightsFixtureUnresearchedApp: App = {
  id: 'example-notes',
  name: 'Example Notes',
  packageName: 'com.example.notes',
  apkFileType: 'APK',
  appIconColor: '#654321',
  targets: [
    {
      version: '1.0.0',
      versionCodes: null,
      isExperimental: false,
      minSdk: 23,
      description: null,
    },
  ],
  supportedVersions: ['1.0.0'],
  latestSupportedVersion: '1.0.0',
  minSdk: 23,
  signatures: null,
  patchCount: 0,
  playStoreUrl:
    'https://play.google.com/store/apps/details?id=com.example.notes',
  docsUrl: '/apps/example-notes',
};

export const insightsFixturePatches: Patch[] = [
  {
    id: 'disable-analytics',
    name: 'Disable analytics',
    description: 'Representative patch with declared options.',
    default: true,
    category: 'analytics',
    dependencies: [],
    compatibleAppIds: ['example-reader'],
    compatiblePackages: [
      {
        packageName: 'com.example.reader',
        name: 'Example Reader',
      },
    ],
    options: [
      {
        key: 'network',
        title: 'Allow network reporting',
        description: 'Declared option used by the fixture predicate.',
        required: false,
        type: 'boolean',
        default: true,
        values: null,
      },
      {
        key: 'mode',
        title: 'Mode',
        description: 'Declared string option.',
        required: false,
        type: 'string',
        default: 'standard',
        values: ['standard', 'strict'],
      },
    ],
    sourceUrl:
      'https://github.com/ihatenodejs/aidans-patches/blob/main/patches/src/main/kotlin/app/aidan/patches/example/Analytics.kt',
  },
];

export const insightsFixtureMetadata = {
  apps: insightsFixtureApps,
  patches: insightsFixturePatches,
};

export const insightsFixtureMetadataWithUnresearchedApp = {
  apps: [...insightsFixtureApps, insightsFixtureUnresearchedApp],
  patches: insightsFixturePatches,
};
