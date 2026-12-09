# ค้นหาสินค้า eBay

ใช้ Node.js 22 ขึ้นไป ไม่ต้องติดตั้งแพ็กเกจ

1. คัดลอก .env.example เป็น .env (PowerShell ใช้ Copy-Item .env.example .env)
2. เปิด https://developer.ebay.com/my/keys แล้วใส่ App ID ใน EBAY_CLIENT_ID และ Cert ID ใน EBAY_CLIENT_SECRET ใน .env ฝั่งเซิร์ฟเวอร์
3. ใช้ EBAY_ENV=production สำหรับสินค้าจริง หรือ sandbox คู่กับ Sandbox keys และรายการสินค้าใน Sandbox
4. ตรวจ OAuth ด้วย `node --env-file=.env server.mjs --check-token` คำสั่งแสดงสถานะและอายุคงเหลือโดยไม่แสดงค่าของ Token
5. เปิดเว็บด้วย `node --env-file=.env server.mjs` แล้วเข้า http://127.0.0.1:3000

รองรับลิงก์หน้าสินค้าที่มี /itm/ และเลขสินค้าโดยตรง โดยเลขอย่างเดียวใช้ EBAY_US หากได้ลิงก์ย่อ ให้เปิดลิงก์แล้วคัดลอก URL หน้าสินค้ามาวาง

เซิร์ฟเวอร์ขอ Application Access Token ด้วย POST /identity/v1/oauth2/token ใช้ client_credentials และ scope https://api.ebay.com/oauth/api_scope แล้วเรียก GET /buy/browse/v1/item/get_item_by_legacy_id พร้อม legacy_item_id, Bearer token และ X-EBAY-C-MARKETPLACE-ID หาก URL ระบุ var จะส่ง legacy_variation_id ด้วย

OAuth สำเร็จยืนยันว่าคีย์ขอ Token ได้ ส่วนการเรียก Browse ใน Production ขึ้นกับสิทธิ์ของแอป ถ้าได้ 403 ให้ตรวจสิทธิ์ใน eBay Developer Program

## Deploy ให้ได้ลิงก์สาธารณะด้วย Render

ลิงก์ localhost ใช้ได้เฉพาะเครื่องที่รันเซิร์ฟเวอร์เท่านั้น หากต้องการ URL ที่เปิดได้จากอินเทอร์เน็ต ให้สร้าง Web Service บนผู้ให้บริการโฮสต์ เช่น Render แล้วกำหนด environment variables ใน Dashboard ของผู้ให้บริการ:

- EBAY_CLIENT_ID: Production App ID
- EBAY_CLIENT_SECRET: Production Cert ID ล่าสุด
- EBAY_ENV: production
- HOST: 0.0.0.0

โปรเจกต์นี้มี render.yaml สำหรับใช้เป็น Blueprint และ package.json สำหรับคำสั่ง start ห้ามอัปโหลดไฟล์ .env ไปยัง Git หรือใส่ Cert ID ลงในโค้ดหน้าเว็บ หลัง Deploy ผู้ให้บริการจะแสดง URL สาธารณะสำหรับเปิดเว็บ

Production keyset ต้องเปิดใช้งานแล้วจึงจะขอ Token ได้

## โควตา eBay ของเว็บ

คำขอ API จำกัดรวม 20 ครั้งต่อนาทีต่อ IP และแคชผลลัพธ์ 2 นาที คำขอที่เหมือนกันและเข้ามาพร้อมกันจะใช้ผลลัพธ์จากงานเดียวกัน หน้า Keyword Search ใช้ Browse API ครั้งเดียวต่อหน้าที่ไม่ได้อยู่ในแคช ยอดขายโดยประมาณดูได้ในหน้ารายละเอียดเมื่อ eBay ส่งข้อมูลมา

เซิร์ฟเวอร์นับการเรียกจริงก่อนส่งไป eBay รวมถึงการลองใหม่ โดยตั้งงบไว้ที่ 1,200 ครั้งสำหรับ Browse, 300 ครั้งสำหรับ Trading และ 48 ครั้งต่อประเภทสำหรับการขอ Application Access Token และการรีเฟรช User Access Token ภายในช่วงย้อนหลัง 24 ชั่วโมง ตัวเลขนี้เป็นงบของเว็บ หากใช้คีย์เดียวกันกับระบบอื่น ให้เผื่อคำขอของระบบเหล่านั้นด้วย

ไฟล์นับโควตาอยู่ในไดเรกทอรีชั่วคราวตามค่าเริ่มต้น จึงอยู่ข้ามการเริ่มโปรเซสใหม่เมื่อระบบไฟล์ยังอยู่ แต่ Render Free อาจลบไฟล์เมื่อเปลี่ยนอินสแตนซ์หรือ deploy ใหม่ สำหรับบริการแบบอินสแตนซ์เดียวที่มีดิสก์ถาวร ให้ตั้ง `EBAY_QUOTA_FILE` เป็นพาธไฟล์บนดิสก์นั้น โค้ดนี้ใช้ตัวนับภายในอินสแตนซ์เดียว หากขยายหลายอินสแตนซ์ต้องใช้ตัวนับส่วนกลาง
