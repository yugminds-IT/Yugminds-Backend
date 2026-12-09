import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from '../database/database.module';
import { InternalModule } from '../modules/internal/internal.module';
import { ErpModule } from './erp.module';
import { ErpGuard } from './access/erp.guard';
import { StorageModule } from '../common/storage/storage.module';

it('ERP + internal modules resolve their dependencies', async () => {
  const mod = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true }),
      DatabaseModule,
      StorageModule,
      ErpModule,
      InternalModule,
    ],
  }).compile();
  expect(mod.get(ErpGuard)).toBeDefined();
  await mod.close();
});
