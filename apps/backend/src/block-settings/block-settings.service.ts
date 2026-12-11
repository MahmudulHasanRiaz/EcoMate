import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { BlockSettingsDto } from './dto/block-settings.dto';
import { tenantCompound } from '../tenancy/tenant-context';

const DEFAULT_SETTINGS = {
  phoneOrderRestriction: {
    maxOrders: 3,
    timeWindowMinutes: 60,
    blockDurationMinutes: 1440,
  },
  ipOrderRestriction: {
    maxOrders: 10,
    timeWindowMinutes: 60,
    blockDurationMinutes: 1440,
  },
  autoBlock: {
    failedLoginThreshold: 5,
    failedLoginWindowMinutes: 10,
    autoFullBlockIp: true,
    autoOrderBlockIp: true,
    autoOrderBlockPhone: true,
  },
  // WordPress companion plugin (Boss 2026-12-09): features that must run
  // inside WordPress after SaaS connection. Order restriction mode is
  // tenant-selectable: 'global' judges against the tenant's full EcoMate
  // order list via the signed bridge; 'site_only' lets the plugin judge
  // against that WordPress site's local orders only (Jannat Fashion pattern).
  wordpressCompanion: {
    orderRestriction: {
      enabled: false,
      mode: 'global',
      maxOrders: 1,
      timeWindowMinutes: 1440,
      message: '',
      supportPhone: '',
    },
    incompleteCapture: { enabled: true },
    phoneValidation: { enabled: true },
    codCeiling: { enabled: false, maxAmount: 0 },
  },
  blockMessages: {
    orderBlockPhone: {
      title: 'Order Blocked',
      message:
        'Your phone number has been temporarily blocked. Please contact support for assistance.',
      ctaLabel: 'Call Support',
      ctaAction: 'tel:01700000000',
    },
    orderBlockIp: {
      title: 'Order Restricted',
      message: 'Orders from your IP address are temporarily restricted.',
      ctaLabel: 'Need Help?',
      ctaAction: 'tel:01700000000',
    },
    fullBlockIp: {
      title: 'Access Denied',
      message: 'Your IP address has been blocked. Please contact support.',
      ctaLabel: 'Contact Support',
      ctaAction: 'tel:01700000000',
    },
  },
};

@Injectable()
export class BlockSettingsService {
  constructor(private readonly prisma: PrismaService) {}

  async getSettings() {
    let settings = await this.prisma.blockSettings.findFirst({
      where: { id: 'singleton' },
    });
    if (!settings) {
      settings = await this.prisma.blockSettings.create({
        data: { id: 'singleton', data: DEFAULT_SETTINGS },
      });
    }
    // Merge defaults under stored data so settings added after a tenant's
    // row was created (e.g. wordpressCompanion) appear without a migration.
    return this.deepMerge(
      JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),
      settings.data,
    ) as typeof DEFAULT_SETTINGS;
  }

  async updateSettings(data: BlockSettingsDto) {
    const current = await this.getSettings();
    const merged = this.deepMerge(current, data);

    const settings = await this.prisma.blockSettings.upsert({
      where: { tenantId_id: tenantCompound({ id: 'singleton' }) },
      create: { id: 'singleton', data: merged },
      update: { data: merged },
    });
    return settings.data as typeof DEFAULT_SETTINGS;
  }

  private deepMerge(target: any, source: any): any {
    const output = { ...target };
    for (const key of Object.keys(source)) {
      if (
        source[key] &&
        typeof source[key] === 'object' &&
        !Array.isArray(source[key])
      ) {
        if (!output[key] || typeof output[key] !== 'object') {
          output[key] = source[key];
        } else {
          output[key] = this.deepMerge(output[key], source[key]);
        }
      } else {
        output[key] = source[key];
      }
    }
    return output;
  }
}
