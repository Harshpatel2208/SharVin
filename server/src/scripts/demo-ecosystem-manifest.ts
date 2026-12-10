import { createHash } from 'node:crypto';
import type { BusinessTier } from '@prisma/client';

export const password = 'Sharad*1910';
export type Group = 'a' | 'b' | 'c';
export const groupLabels = { a: 'Kirana / Grocery', b: 'Home Decor & Home Useables', c: 'Electronics' };
const cities = [
  ['Kalol', '382721', 23.246, 72.497], ['Gandhinagar', '382016', 23.215, 72.636],
  ['Ahmedabad', '380001', 23.023, 72.579], ['Surat', '395003', 21.196, 72.831],
  ['Vadodara', '390001', 22.307, 73.182], ['Rajkot', '360001', 22.303, 70.802],
] as const;
const given = ['Harsh', 'Jignesh', 'Bhavesh', 'Kavita', 'Mehul', 'Rina', 'Nilesh', 'Hetal', 'Ketan', 'Anjali', 'Pranav', 'Isha', 'Rakesh'];
const surnames = ['Patel', 'Shah', 'Desai', 'Prajapati', 'Joshi', 'Mehta', 'Trivedi', 'Parmar', 'Thakkar'];
const structure: readonly (readonly [Group, BusinessTier, readonly string[], (readonly number[])?])[] = [
  ['a', 'wholesaler', ['Shreeji Kirana & Grain Depot', 'Mahalaxmi FMCG Wholesale', 'Umiya Oil & Pulses Traders'], [0, 1, 2]],
  ['a', 'retailer', ['Patel Provision Store', 'Ambika Supermart', 'Gayatri Kirana Bhandar', 'Sardar Bazar General Store', 'Shakti Daily Needs']],
  ['b', 'distributor', ['Vardhman Home & Living Distribution', 'Navkar Kitchen & Decor Agencies'], [2, 3]],
  ['b', 'wholesaler', ['Kalpataru Homeware Wholesale', 'Shree Ram Crockery & Appliances', 'Aakar Lighting & Decor Mart', 'Devika Household Distributors', 'Prime Living Trade House']],
  ['b', 'retailer', ['Sargam Home Decor', 'Swastik Bartan & Appliances', 'Milan Crockery House', 'Anand Lights & Interiors', 'Krupa Kitchen Gallery', 'Tulsi Home Store', 'Sahaj Lights', 'Madhav Modern Kitchen', 'Shubh Living', 'Kavya Home Needs', 'Kesar Curtains', 'Shree Ganesh Bartan', 'Avani Kitchen & Decor', 'Mantra Homewares', 'Vraj Interiors Store']],
  ['c', 'factory', ['Surya Precision Electronics Pvt. Ltd.', 'Apex Volt Consumer Tech Manufacturing'], [1, 2]],
  ['c', 'distributor', ['Gujarat Digital Systems', 'Western Infotech & Audio Distribution', 'Kiran Electro Supply Chain']],
  ['c', 'wholesaler', ['Relief Road Mobile & Accessories', 'Shreeji Electro Hub', 'Metro IT & Peripherals', 'Nirman Power & Audio Wholesale', 'Arihant Digital Traders', 'Vishwas Computer Supply', 'Radhe Electric Stockists', 'Neelkanth Mobile Trade']],
  ['c', 'retailer', ['Infocity Gadget Zone', 'Patel Electronics & Mobiles', 'TechPoint Digital Store', 'Shivam Electric & Sound', 'Sundar Mobile Corner', 'Khodiyar Home Electronics', 'Urban Byte Gadgets', 'Ganesh Cable House', 'Aashka Digital World', 'Navrang Appliance Shop']],
];

export function id(key: string) {
  const hash = createHash('sha256').update('sharvin-demo-ecosystem:v1:' + key).digest('hex');
  return [hash.slice(0, 8), hash.slice(8, 12), '8' + hash.slice(13, 16), 'a' + hash.slice(17, 20), hash.slice(20, 32)].join('-');
}

function gstin(index: number) {
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const prefix = '24ZXZPD' + String(8001 + index).padStart(4, '0') + 'Z1Z';
  const checksum = [...prefix].reverse().reduce((sum, char, index) => {
    const product = alphabet.indexOf(char) * (index % 2 === 0 ? 2 : 1);
    return sum + Math.floor(product / 36) + product % 36;
  }, 0);
  return prefix + alphabet[(36 - checksum % 36) % 36];
}

let sequence = 0;
export const accounts = structure.flatMap(([group, tier, names, cityIndices]) => names.map((businessName, index) => {
  const number = ++sequence;
  const key = tier + group + (index + 1);
  const [city, postalCode, latitude, longitude] = cities[cityIndices?.[index] ?? number % cities.length];
  return {
    id: id('user:' + key), key, group, tier, email: key + '@gmail.com', phone: String(9100000000 + number), businessName,
    fullName: given[(number - 1) % given.length] + ' ' + surnames[(number - 1) % surnames.length],
    city, postalCode, latitude, longitude, addressLine1: 'Demo Trade Market, Unit ' + (100 + number),
    gstNumber: tier !== 'retailer' || index % 3 !== 2 ? gstin(number) : null,
  };
}));
export type Account = typeof accounts[number];

let state = 20261201;
export function random() {
  state = (state + 0x6D2B79F5) | 0;
  let value = Math.imul(state ^ state >>> 15, 1 | state);
  value ^= value + Math.imul(value ^ value >>> 7, 61 | value);
  return ((value ^ value >>> 14) >>> 0) / 4294967296;
}
function shuffle<T>(items: T[]) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}
const groupTier = (group: Group, tier: BusinessTier) => accounts.filter((account) => account.group === group && account.tier === tier);
const connections: { id: string; buyer: Account; seller: Account }[] = [];
function connect(buyer: Account, seller: Account) {
  if (connections.some((pair) => pair.buyer.id === buyer.id && pair.seller.id === seller.id)) return;
  connections.push({ id: id('connection:' + buyer.key + ':' + seller.key), buyer, seller });
}
const [a1, ...aSellers] = groupTier('a', 'wholesaler');
const [ar1, ...aRetailers] = groupTier('a', 'retailer');
const [ar2, ar3, ar4, ar5] = shuffle(aRetailers);
connect(ar1, a1); connect(ar1, aSellers[0]); connect(ar2, aSellers[0]); connect(ar2, aSellers[1]);
connect(ar3, aSellers[1]); connect(ar4, a1); connect(ar5, aSellers[1]);
const [bd1, bd2] = groupTier('b', 'distributor');
const [bw1, ...remainingB] = groupTier('b', 'wholesaler');
const bs = [bw1, ...shuffle(remainingB)];
bs.slice(0, 4).forEach((buyer) => connect(buyer, bd1));
bs.slice(2).forEach((buyer) => connect(buyer, bd2));
groupTier('b', 'retailer').forEach((buyer, index) => [0, 1, 2].forEach((offset) => connect(buyer, bs[(index + offset) % bs.length])));
const [cf1, cf2] = groupTier('c', 'factory');
const [cd1, cd2, cd3] = groupTier('c', 'distributor');
for (const [buyer, supplier] of [[cd1, cf1], [cd2, cf1], [cd2, cf2], [cd3, cf2]] as const) connect(buyer, supplier);
const [cw1, ...remainingC] = groupTier('c', 'wholesaler');
const cs = [cw1, ...shuffle(remainingC)];
cs.forEach((buyer, index) => {
  const suppliers = index === 0 ? [cd1, cd2] : shuffle([cd1, cd2, cd3]).slice(0, index % 3 === 0 ? 3 : 2);
  suppliers.forEach((seller) => connect(buyer, seller));
});
groupTier('c', 'retailer').forEach((buyer, index) => {
  const required = [cs[index % cs.length], cs[(index + 3) % cs.length]];
  const extras = shuffle(cs.filter((seller) => !required.includes(seller))).slice(0, index % 3);
  [...required, ...extras].forEach((seller) => connect(buyer, seller));
});
export { connections };

export function validateManifest() {
  const counts = { a: 8, b: 22, c: 23 };
  if (accounts.length !== 53 || new Set(accounts.map((account) => account.email)).size !== 53) throw new Error('Invalid account manifest.');
  for (const [group, count] of Object.entries(counts)) {
    const members = accounts.filter((account) => account.group === group);
    if (members.length !== count) throw new Error('Unexpected group size: ' + group);
    for (const account of members) {
      const degree = connections.filter(({ buyer, seller }) => buyer.id === account.id || seller.id === account.id).length;
      const minimum = group === 'a' ? account.tier === 'retailer' ? 1 : 2 : group === 'b' ? 3 : 2;
      if (degree < minimum) throw new Error('Insufficient partnerships for ' + account.key);
      if (group === 'c' && account.tier === 'wholesaler' && connections.filter(({ seller, buyer }) => seller.id === account.id && buyer.tier === 'retailer').length < 2) throw new Error('Insufficient retailers for ' + account.key);
    }
  }
  if (connections.filter(({ buyer }) => buyer.group === 'a').length !== 7) throw new Error('Group A needs exactly seven connections.');
}

type Sku = readonly [name: string, brand: string, wholesale: number, mrp: number, gstRate: number];
export const products: Record<Group, readonly Sku[]> = {
  a: [
    ['Fortune Sunlite Sunflower Oil 1L', 'Fortune', 116, 145, 5], ['Gulab Sing Tel (Groundnut Oil) 1L Pouch', 'Gulab', 167, 195, 5],
    ['Aashirvaad Shudh Chakki Atta 5kg', 'Aashirvaad', 214, 260, 5], ['Tata Salt Iodised 1kg', 'Tata', 23, 30, 0],
    ['Madhur Pure Sugar 5kg', 'Madhur', 219, 270, 5], ['India Gate Basmati Rice 5kg', 'India Gate', 520, 695, 5],
    ['Wagh Bakri Premium Tea 500g', 'Wagh Bakri', 198, 245, 5], ['Parle-G Gold Biscuits', 'Parle', 19, 25, 18],
    ['Amul Pure Ghee 1L', 'Amul', 570, 660, 12], ['Balaji Simply Salted Wafers', 'Balaji', 16, 20, 12],
    ['Unjha Tuver Dal 1kg', 'Unjha', 122, 157, 5], ['Surf Excel Easy Wash 1kg', 'Surf Excel', 132, 165, 18],
    ['Everest Haldi Powder 200g', 'Everest', 69, 85, 5], ['Colgate Strong Teeth 200g', 'Colgate', 96, 119, 18],
  ],
  b: [
    ['Philips 20W LED Batten Tube Light', 'Philips', 177, 289, 18], ['Wipro Garnet 9W Smart LED Bulb', 'Wipro', 345, 699, 18],
    ['Gala Jet Spin Mop Set with Bucket', 'Gala', 889, 1499, 18], ['Prestige PIC 20 Induction Cooktop', 'Prestige', 1749, 2995, 18],
    ['Milton Thermosteel 1L Flask', 'Milton', 681, 1199, 18], ['Borosil Mixing Bowl 3-Pc Glass Set', 'Borosil', 849, 1490, 18],
    ['Ajanta Quartz Decorative Wall Clock', 'Ajanta', 309, 599, 18], ['Hawkins Contura 3L Pressure Cooker', 'Hawkins', 1499, 2340, 12],
    ['Pigeon Non-Stick Tawa 280mm', 'Pigeon', 483, 915, 12], ['LED Warm White Copper Fairy Lights 10m', 'Prakash', 145, 349, 18],
    ['Velvet Cushion Cover Set of 5', 'Vraj Homeware', 289, 599, 5], ['Cello Airtight Kitchen Container Set (6 pcs)', 'Cello', 289, 499, 18],
    ['Stainless Steel Expandable Curtain Rod', 'Aakar', 355, 749, 18], ['Ceramic Aroma Oil Diffuser Lamp', 'Devika Home', 179, 399, 18],
    ['Anchor 4-Socket Extension Board', 'Anchor', 429, 799, 18],
  ],
  c: [
    ['boAt Airdopes 141 TWS Earbuds', 'boAt', 799, 1499, 18], ['boAt Rockerz 255 Pro+ Neckband', 'boAt', 699, 1299, 18],
    ['Portronics Luxcell 20000mAh Power Bank', 'Portronics', 985, 1699, 18], ['TP-Link Archer C6 Dual-Band Wi-Fi Router', 'TP-Link', 1749, 2799, 18],
    ['SanDisk Ultra 64GB USB 3.0 Pendrive', 'SanDisk', 415, 799, 18], ['Syska 33W GaN Fast Charger', 'Syska', 575, 1299, 18],
    ['Ambrane Braided Type-C 60W Cable', 'Ambrane', 149, 399, 18], ['Zebronics Transformer Gaming Keyboard & Mouse Combo', 'Zebronics', 829, 1599, 18],
    ['Crompton High-Speed 1200mm Ceiling Fan', 'Crompton', 1499, 2799, 18], ['V-Guard Digi 200 Voltage Stabilizer', 'V-Guard', 1639, 2899, 18],
    ['JBL Go 3 Portable Bluetooth Speaker', 'JBL', 1949, 3499, 18], ['Noise ColorFit Pulse Smartwatch', 'Noise', 995, 2599, 18],
    ['Logitech M185 Wireless Optical Mouse', 'Logitech', 589, 999, 18], ['GM Modular 6-Way Surge Protector', 'GM Modular', 679, 1299, 18],
  ],
};
