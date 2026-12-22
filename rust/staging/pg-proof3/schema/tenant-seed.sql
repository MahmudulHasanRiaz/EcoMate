-- Seed two tenants. Owner/superuser + replica role bypasses the
-- tenant_id_guard trigger for seeding only; Rust proof connects as
-- ecomate_app (NOBYPASSRLS) so RLS+trigger bind for real.
SET session_replication_role = replica;
-- Tenant A = 11111111-1111-4111-8111-111111111111
-- Tenant B = 22222222-2222-4222-8222-222222222222
INSERT INTO "OrderStatus" (tenant_id,id,name,"isInitial","sortOrder") VALUES
 ('11111111-1111-4111-8111-111111111111','status-pending','Pending',true,1),
 ('22222222-2222-4222-8222-222222222222','status-pending','Pending',true,1);
INSERT INTO "PaymentOption" (tenant_id,id,type,enabled) VALUES
 ('11111111-1111-4111-8111-111111111111','po-cod','CASH_ON_DELIVERY',true),
 ('22222222-2222-4222-8222-222222222222','po-cod','CASH_ON_DELIVERY',true);
INSERT INTO "SystemSetting" (tenant_id,key,value) VALUES
 ('11111111-1111-4111-8111-111111111111','delivery_charge','60'),
 ('22222222-2222-4222-8222-222222222222','delivery_charge','80');
INSERT INTO "Product" (tenant_id,id,name,type,"basePrice","salePrice","isActive","availabilityMode",stock,"reservedStock","manageStock",sku) VALUES
 ('11111111-1111-4111-8111-111111111111','prod-a','Panjabi A','simple',500.00,450.25,true,'MANAGED_STOCK',10,0,true,'SKU-A'),
 ('22222222-2222-4222-8222-222222222222','prod-b','Panjabi B','simple',700.00,NULL,true,'MANAGED_STOCK',5,0,true,'SKU-B');
INSERT INTO "Discount" (tenant_id,id,scope,type,value,"minOrderAmount","minQuantity","maxDiscountAmount") VALUES
 ('11111111-1111-4111-8111-111111111111','disc-10','ALL','PERCENTAGE',10,0,0,100);
INSERT INTO "Coupon" (tenant_id,id,code,type,value,"percentageCap","usedCount") VALUES
 ('11111111-1111-4111-8111-111111111111','coupon-save','SAVE10','percentage',10,60,0);
SET session_replication_role = DEFAULT;
