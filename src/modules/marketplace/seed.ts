import { eq } from 'drizzle-orm';
import { menuItems, restaurants, users, type MenuAddon } from '../../db/schema.js';
import { getDb } from '../../infra/db.js';
import { hashPassword } from '../auth/password.js';
import { dishThumbArt, restaurantBannerArt } from './artwork.js';

interface SeedDish {
  name: string;
  description: string;
  category: string;
  priceRs: number;
  isVeg: boolean;
  prepMinutes: number;
  addons?: Array<{ id: string; name: string; priceRs: number; isVeg?: boolean }>;
}

interface SeedRestaurant {
  email: string;
  ownerName: string;
  name: string;
  description: string;
  cuisine: string;
  cuisines: string[];
  address: string;
  city: string;
  lat: number;
  lng: number;
  avgPrepMinutes: number;
  deliveryFeeRs: number;
  serviceRadiusKm: number;
  dishes: SeedDish[];
}

function toAddons(list?: SeedDish['addons']): MenuAddon[] {
  if (!list) return [];
  return list.map((a) => ({
    id: a.id,
    name: a.name,
    price_minor: String(Math.round(a.priceRs * 100)),
    is_veg: a.isVeg ?? true,
    is_available: true,
  }));
}

export const DEMO_RESTAURANTS: SeedRestaurant[] = [
  {
    email: 'demo.northindian@tomato.local',
    ownerName: 'Aarav Demo Kitchen',
    name: 'Tandoor Courtyard (Demo)',
    description: 'Slow-simmered curries, clay-oven breads, and hearty North Indian comfort meals.',
    cuisine: 'North Indian',
    cuisines: ['North Indian', 'Mughlai', 'Breads'],
    address: 'Block M, Connaught Place Outer Circle, New Delhi',
    city: 'New Delhi',
    lat: 28.6289,
    lng: 77.2191,
    avgPrepMinutes: 22,
    deliveryFeeRs: 30,
    serviceRadiusKm: 8,
    dishes: [
      {
        name: 'Dal Makhani',
        description: 'Black lentils slow-cooked overnight with tomato puree, ginger, and fresh cream.',
        category: 'Mains',
        priceRs: 260,
        isVeg: true,
        prepMinutes: 18,
        addons: [
          { id: 'extra-butter', name: 'Extra White Butter', priceRs: 30 },
          { id: 'mini-rice', name: 'Side Steamed Rice', priceRs: 60 },
        ],
      },
      {
        name: 'Paneer Butter Masala',
        description: 'Soft cottage cheese cubes in a mildly spiced cashew-tomato gravy.',
        category: 'Mains',
        priceRs: 290,
        isVeg: true,
        prepMinutes: 18,
        addons: [{ id: 'extra-paneer', name: 'Extra Paneer Portion', priceRs: 80 }],
      },
      {
        name: 'Butter Chicken',
        description: 'Chargrilled chicken morsels folded into a silky spiced tomato butter sauce.',
        category: 'Mains',
        priceRs: 340,
        isVeg: false,
        prepMinutes: 22,
        addons: [{ id: 'extra-gravy', name: 'Extra Gravy Cup', priceRs: 60 }],
      },
      {
        name: 'Kadhai Paneer',
        description: 'Cottage cheese tossed with bell peppers, onions, and freshly ground coriander spice.',
        category: 'Mains',
        priceRs: 280,
        isVeg: true,
        prepMinutes: 18,
      },
      {
        name: 'Chicken Tikka Masala',
        description: 'Smoky tandoor-roasted chicken in an aromatic onion-tomato masala.',
        category: 'Mains',
        priceRs: 360,
        isVeg: false,
        prepMinutes: 24,
      },
      {
        name: 'Garlic Butter Naan',
        description: 'Hand-stretched leavened flatbread brushed with roasted garlic and melted butter.',
        category: 'Breads',
        priceRs: 65,
        isVeg: true,
        prepMinutes: 10,
      },
      {
        name: 'Tandoori Roti',
        description: 'Whole-wheat flatbread baked crisp inside a clay oven.',
        category: 'Breads',
        priceRs: 35,
        isVeg: true,
        prepMinutes: 8,
      },
      {
        name: 'Laccha Paratha',
        description: 'Multi-layered flaky whole-wheat paratha finished with light ghee.',
        category: 'Breads',
        priceRs: 60,
        isVeg: true,
        prepMinutes: 10,
      },
      {
        name: 'Paneer Tikka Skewers',
        description: 'Hung-curd marinated paneer and peppers grilled to a light char.',
        category: 'Starters',
        priceRs: 250,
        isVeg: true,
        prepMinutes: 16,
        addons: [{ id: 'mint-chutney', name: 'Extra Mint Chutney', priceRs: 25 }],
      },
      {
        name: 'Jeera Basmati Rice',
        description: 'Long-grain basmati steamed with roasted cumin seeds.',
        category: 'Rice',
        priceRs: 160,
        isVeg: true,
        prepMinutes: 12,
      },
      {
        name: 'Sweet Rose Lassi',
        description: 'Chilled churned yogurt drink delicately flavored with rose water.',
        category: 'Beverages',
        priceRs: 95,
        isVeg: true,
        prepMinutes: 5,
      },
    ],
  },
  {
    email: 'demo.southindian@tomato.local',
    ownerName: 'Meenakshi Demo Kitchen',
    name: 'Dakshin Filter Kitchen (Demo)',
    description: 'Crisp fermented dosas, fluffy idlis, coastal curries, and brass-tumbler filter coffee.',
    cuisine: 'South Indian',
    cuisines: ['South Indian', 'Tiffin', 'Beverages'],
    address: 'Baba Kharak Singh Marg, New Delhi',
    city: 'New Delhi',
    lat: 28.6258,
    lng: 77.2072,
    avgPrepMinutes: 16,
    deliveryFeeRs: 25,
    serviceRadiusKm: 8,
    dishes: [
      {
        name: 'Classic Masala Dosa',
        description: 'Golden crisp rice-lentil crepe filled with spiced potato bhaji, served with sambar & chutneys.',
        category: 'Dosas',
        priceRs: 160,
        isVeg: true,
        prepMinutes: 14,
        addons: [
          { id: 'ghee-roast', name: 'Ghee Roast Upgrade', priceRs: 35 },
          { id: 'extra-sambar', name: 'Extra Sambar Cup', priceRs: 30 },
        ],
      },
      {
        name: 'Mysore Butter Dosa',
        description: 'Crisp dosa layered with spicy garlic-red chili chutney and spiced potato mash.',
        category: 'Dosas',
        priceRs: 195,
        isVeg: true,
        prepMinutes: 15,
      },
      {
        name: 'Rava Onion Dosa',
        description: 'Lacy semolina crepe studded with caramelized onions, green chilies, and curry leaves.',
        category: 'Dosas',
        priceRs: 185,
        isVeg: true,
        prepMinutes: 16,
      },
      {
        name: 'Steamed Idli (3 Pcs)',
        description: 'Cloud-soft fermented rice cakes served piping hot with lentil sambar and coconut chutney.',
        category: 'Tiffin',
        priceRs: 110,
        isVeg: true,
        prepMinutes: 10,
        addons: [{ id: 'podi-ghee', name: 'Gunpowder Podi & Ghee', priceRs: 40 }],
      },
      {
        name: 'Medu Vada (2 Pcs)',
        description: 'Crispy savory urad-dal doughnuts with cracked pepper and curry leaves.',
        category: 'Tiffin',
        priceRs: 120,
        isVeg: true,
        prepMinutes: 12,
      },
      {
        name: 'Mixed Veg Uttapam',
        description: 'Thick savory lentil pancake topped with diced tomatoes, onions, and coriander.',
        category: 'Tiffin',
        priceRs: 165,
        isVeg: true,
        prepMinutes: 15,
      },
      {
        name: 'Lemon Rice',
        description: 'Tempering of mustard, roasted peanuts, and curry leaves folded into tangy rice.',
        category: 'Rice',
        priceRs: 150,
        isVeg: true,
        prepMinutes: 12,
      },
      {
        name: 'Curd Rice with Pomegranate',
        description: 'Cooling spiced yogurt rice tempered with ginger, mustard, and fresh ruby arils.',
        category: 'Rice',
        priceRs: 145,
        isVeg: true,
        prepMinutes: 10,
      },
      {
        name: 'Pepper Chicken Fry',
        description: 'Southern-style dry roasted chicken tossed with freshly cracked black pepper and shallots.',
        category: 'Specials',
        priceRs: 295,
        isVeg: false,
        prepMinutes: 20,
      },
      {
        name: 'Madras Filter Coffee',
        description: 'Freshly brewed chicory-blend decoction frothed with hot milk in a sealed flask.',
        category: 'Beverages',
        priceRs: 75,
        isVeg: true,
        prepMinutes: 5,
      },
    ],
  },
  {
    email: 'demo.chinese@tomato.local',
    ownerName: 'Chen Demo Kitchen',
    name: 'Wok & Lantern (Demo)',
    description: 'High-flame Indo-Chinese noodles, crispy starters, dumplings, and fragrant rice bowls.',
    cuisine: 'Chinese',
    cuisines: ['Chinese', 'Asian', 'Momos'],
    address: 'Khan Market Middle Lane, New Delhi',
    city: 'New Delhi',
    lat: 28.6001,
    lng: 77.2270,
    avgPrepMinutes: 18,
    deliveryFeeRs: 30,
    serviceRadiusKm: 8,
    dishes: [
      {
        name: 'Veg Hakka Noodles',
        description: 'Wok-tossed noodles with crisp cabbage, julienned carrots, bell peppers, and soy.',
        category: 'Noodles',
        priceRs: 190,
        isVeg: true,
        prepMinutes: 14,
        addons: [{ id: 'chili-oil', name: 'House Chili Oil Dip', priceRs: 30 }],
      },
      {
        name: 'Schezwan Chicken Noodles',
        description: 'Smoky noodles stir-fried with shredded chicken and house-roasted red chili paste.',
        category: 'Noodles',
        priceRs: 250,
        isVeg: false,
        prepMinutes: 16,
      },
      {
        name: 'Burnt Garlic Fried Rice',
        description: 'Fragrant jasmine-style rice tossed with crisp golden garlic and spring onion greens.',
        category: 'Rice',
        priceRs: 210,
        isVeg: true,
        prepMinutes: 14,
      },
      {
        name: 'Veg Manchurian Gravy',
        description: 'Crispy vegetable dumplings simmered in a savory ginger-garlic soy sauce.',
        category: 'Mains',
        priceRs: 220,
        isVeg: true,
        prepMinutes: 16,
      },
      {
        name: 'Chilli Paneer Dry',
        description: 'Golden paneer cubes tossed with diced capsicum, onions, green chili, and light soy.',
        category: 'Starters',
        priceRs: 245,
        isVeg: true,
        prepMinutes: 15,
      },
      {
        name: 'Kung Pao Chicken',
        description: 'Tender chicken tossed with roasted peanuts, bell peppers, and tangy dark glaze.',
        category: 'Mains',
        priceRs: 295,
        isVeg: false,
        prepMinutes: 18,
      },
      {
        name: 'Steamed Veg Momos (6 Pcs)',
        description: 'Delicate thin-wrapped dumplings filled with seasoned cabbage, carrot, and ginger.',
        category: 'Momos',
        priceRs: 150,
        isVeg: true,
        prepMinutes: 14,
        addons: [{ id: 'spicy-dip', name: 'Extra Spicy Tomato Chutney', priceRs: 25 }],
      },
      {
        name: 'Pan-Fried Chicken Momos (6 Pcs)',
        description: 'Seared juicy chicken dumplings tossed lightly with spring onion and sesame.',
        category: 'Momos',
        priceRs: 210,
        isVeg: false,
        prepMinutes: 16,
      },
      {
        name: 'Crispy Vegetable Spring Rolls',
        description: 'Golden-fried pastry rolls stuffed with glass noodles and crunchy vegetables.',
        category: 'Starters',
        priceRs: 175,
        isVeg: true,
        prepMinutes: 13,
      },
      {
        name: 'Hot & Sour Veg Soup',
        description: 'Comforting peppery broth with tofu, mushrooms, carrots, and scallions.',
        category: 'Soups',
        priceRs: 140,
        isVeg: true,
        prepMinutes: 10,
      },
    ],
  },
  {
    email: 'demo.biryani@tomato.local',
    ownerName: 'Zoya Demo Kitchen',
    name: "Nizam's Handi House (Demo)",
    description: 'Sealed clay-pot dum biryanis layered with aged saffron basmati and slow-roasted spices.',
    cuisine: 'Biryani',
    cuisines: ['Biryani', 'Hyderabadi', 'Kebabs'],
    address: 'Bengali Market Corner, Mandi House, New Delhi',
    city: 'New Delhi',
    lat: 28.6275,
    lng: 77.2335,
    avgPrepMinutes: 24,
    deliveryFeeRs: 35,
    serviceRadiusKm: 8,
    dishes: [
      {
        name: 'Hyderabadi Chicken Dum Biryani',
        description: 'Marinated chicken and saffron basmati slow-cooked under dough seal with crispy onions.',
        category: 'Biryani',
        priceRs: 320,
        isVeg: false,
        prepMinutes: 22,
        addons: [
          { id: 'extra-raita', name: 'Burhani Garlic Raita', priceRs: 40 },
          { id: 'extra-salan', name: 'Mirchi Ka Salan', priceRs: 45 },
          { id: 'boiled-egg', name: 'Add Spiced Boiled Egg', priceRs: 30, isVeg: false },
        ],
      },
      {
        name: 'Subz Zafrani Dum Biryani',
        description: 'Seasonal vegetables, paneer, and aromatic mint layered in fragrant saffron rice.',
        category: 'Biryani',
        priceRs: 260,
        isVeg: true,
        prepMinutes: 20,
        addons: [{ id: 'extra-raita-v', name: 'Mint Cucumber Raita', priceRs: 35 }],
      },
      {
        name: 'Lucknowi Paneer Biryani',
        description: 'Mildly spiced Awadhi-style biryani with roasted paneer and rose-kewra aroma.',
        category: 'Biryani',
        priceRs: 275,
        isVeg: true,
        prepMinutes: 20,
      },
      {
        name: 'Kolkata Egg Biryani',
        description: 'Spiced eggs and golden baby potato nestled in delicately flavored basmati rice.',
        category: 'Biryani',
        priceRs: 235,
        isVeg: false,
        prepMinutes: 18,
      },
      {
        name: 'Chicken Seekh Kebab (4 Pcs)',
        description: 'Minced spiced chicken skewers grilled smoky over live charcoal.',
        category: 'Kebabs',
        priceRs: 260,
        isVeg: false,
        prepMinutes: 16,
      },
      {
        name: 'Hara Bhara Kebab (5 Pcs)',
        description: 'Spinach, green pea, and potato patties crisp-griddled with toasted cashew center.',
        category: 'Kebabs',
        priceRs: 210,
        isVeg: true,
        prepMinutes: 14,
      },
      {
        name: 'Boneless Chicken Tikka Biryani',
        description: 'Chargrilled boneless chicken tikka layered inside tangy masala basmati rice.',
        category: 'Biryani',
        priceRs: 345,
        isVeg: false,
        prepMinutes: 22,
      },
      {
        name: 'Double Ka Meetha',
        description: 'Traditional warm saffron milk pudding soaked with roasted nuts and cardamom.',
        category: 'Desserts',
        priceRs: 140,
        isVeg: true,
        prepMinutes: 8,
      },
      {
        name: 'Mint Masala Chaas',
        description: 'Chilled spiced buttermilk blended with roasted cumin and fresh mint leaves.',
        category: 'Beverages',
        priceRs: 70,
        isVeg: true,
        prepMinutes: 5,
      },
      {
        name: 'Cucumber Onion Raita',
        description: 'Cool whipped yogurt seasoned with roasted jeera and black salt.',
        category: 'Sides',
        priceRs: 65,
        isVeg: true,
        prepMinutes: 5,
      },
    ],
  },
  {
    email: 'demo.pizza@tomato.local',
    ownerName: 'Marco Demo Kitchen',
    name: 'Brick Oven Pizzeria (Demo)',
    description: '48-hour fermented sourdough crusts baked blistered hot with fresh mozzarella and basil.',
    cuisine: 'Pizza',
    cuisines: ['Pizza', 'Italian', 'Sides'],
    address: 'Janpath Lane, Near Tolstoy Marg, New Delhi',
    city: 'New Delhi',
    lat: 28.6226,
    lng: 77.2194,
    avgPrepMinutes: 20,
    deliveryFeeRs: 35,
    serviceRadiusKm: 8,
    dishes: [
      {
        name: 'Classic Margherita Pizza',
        description: 'San Marzano-style tomato sauce, fresh mozzarella, olive oil, and torn sweet basil.',
        category: 'Classic Pizzas',
        priceRs: 280,
        isVeg: true,
        prepMinutes: 16,
        addons: [
          { id: 'extra-cheese', name: 'Extra Mozzarella', priceRs: 65 },
          { id: 'jalapenos', name: 'Pickled Jalapeños', priceRs: 35 },
          { id: 'olives', name: 'Black Olives', priceRs: 40 },
        ],
      },
      {
        name: 'Farmhouse Veggie Supreme',
        description: 'Charred peppers, sweet corn, mushrooms, red onions, and oregano over mozzarella.',
        category: 'Classic Pizzas',
        priceRs: 340,
        isVeg: true,
        prepMinutes: 18,
      },
      {
        name: 'Smoked Chicken & Pepper Pizza',
        description: 'Herb-roasted chicken strips with caramelized onions and roasted bell peppers.',
        category: 'Non-Veg Pizzas',
        priceRs: 390,
        isVeg: false,
        prepMinutes: 18,
        addons: [{ id: 'extra-chicken', name: 'Extra Roast Chicken', priceRs: 85, isVeg: false }],
      },
      {
        name: 'Tandoori Paneer Melt Pizza',
        description: 'Smoky spiced paneer cubes, crisp capsicum, red paprika, and tangy mint drizzle.',
        category: 'Specialty Pizzas',
        priceRs: 365,
        isVeg: true,
        prepMinutes: 18,
      },
      {
        name: 'Pepperoni Classic Pizza',
        description: 'Crisp curled chicken pepperoni layered generously over bubbly aged cheese.',
        category: 'Non-Veg Pizzas',
        priceRs: 420,
        isVeg: false,
        prepMinutes: 18,
      },
      {
        name: 'Wild Mushroom Truffle Pizza',
        description: 'Sautéed cremini mushrooms, roasted garlic cream base, thyme, and mozzarella.',
        category: 'Specialty Pizzas',
        priceRs: 380,
        isVeg: true,
        prepMinutes: 19,
      },
      {
        name: 'Cheesy Garlic Breadsticks',
        description: 'Freshly baked herb butter breadsticks topped with bubbling mozzarella.',
        category: 'Sides',
        priceRs: 165,
        isVeg: true,
        prepMinutes: 12,
        addons: [{ id: 'marinara-dip', name: 'Warm Marinara Dip', priceRs: 30 }],
      },
      {
        name: 'Penne Arrabbiata',
        description: 'Al dente penne tossed in spicy crushed-tomato garlic sauce with fresh parsley.',
        category: 'Pasta',
        priceRs: 270,
        isVeg: true,
        prepMinutes: 16,
      },
      {
        name: 'Choco Lava Cup',
        description: 'Warm dark chocolate cake with a molten fudgy core.',
        category: 'Desserts',
        priceRs: 130,
        isVeg: true,
        prepMinutes: 10,
      },
      {
        name: 'Sparkling Lemon Iced Tea',
        description: 'House-brewed chilled black tea with fresh lemon juice and mint.',
        category: 'Beverages',
        priceRs: 95,
        isVeg: true,
        prepMinutes: 4,
      },
    ],
  },
  {
    email: 'demo.burgers@tomato.local',
    ownerName: 'Kabir Demo Kitchen',
    name: 'Griddle Smash Co. (Demo)',
    description: 'Crispy-edged smashed burgers, toasted brioche buns, loaded fries, and thick shakes.',
    cuisine: 'Burgers',
    cuisines: ['Burgers', 'Fast Food', 'Shakes'],
    address: 'Inner Circle, Rajiv Chowk Block E, New Delhi',
    city: 'New Delhi',
    lat: 28.6318,
    lng: 77.2206,
    avgPrepMinutes: 15,
    deliveryFeeRs: 25,
    serviceRadiusKm: 8,
    dishes: [
      {
        name: 'Classic Crispy Veg Burger',
        description: 'Golden herb-potato patty, crisp lettuce, tomato, pickled gherkins, and house mayo.',
        category: 'Veg Burgers',
        priceRs: 155,
        isVeg: true,
        prepMinutes: 12,
        addons: [
          { id: 'cheddar-slice', name: 'Extra Cheddar Slice', priceRs: 30 },
          { id: 'peri-fries', name: 'Upgrade to Peri-Peri Fries', priceRs: 90 },
        ],
      },
      {
        name: 'Smoky Paneer Crunch Burger',
        description: 'Panko-crusted paneer slab brushed with smoky chipotle glaze on a buttered bun.',
        category: 'Veg Burgers',
        priceRs: 215,
        isVeg: true,
        prepMinutes: 14,
      },
      {
        name: 'Double Smash Chicken Burger',
        description: 'Two seared chicken patties layered with melted cheddar, caramelized onions, and mustard sauce.',
        category: 'Non-Veg Burgers',
        priceRs: 265,
        isVeg: false,
        prepMinutes: 15,
        addons: [{ id: 'extra-patty', name: 'Add Extra Chicken Patty', priceRs: 85, isVeg: false }],
      },
      {
        name: 'Fiery Fried Chicken Burger',
        description: 'Buttermilk crispy chicken thigh tossed in mild chili oil with crunchy slaw.',
        category: 'Non-Veg Burgers',
        priceRs: 250,
        isVeg: false,
        prepMinutes: 15,
      },
      {
        name: 'Mushroom Swiss Melt Burger',
        description: 'Grilled bean-mushroom patty topped with garlicky sautéed mushrooms and melted cheese.',
        category: 'Veg Burgers',
        priceRs: 225,
        isVeg: true,
        prepMinutes: 14,
      },
      {
        name: 'Classic Salted Fries',
        description: 'Double-fried crisp skin-on potato fries dusted lightly with sea salt.',
        category: 'Sides',
        priceRs: 110,
        isVeg: true,
        prepMinutes: 8,
      },
      {
        name: 'Loaded Cheese & Jalapeño Fries',
        description: 'Crispy fries smothered in warm cheddar sauce, scallions, and sliced jalapeños.',
        category: 'Sides',
        priceRs: 175,
        isVeg: true,
        prepMinutes: 10,
      },
      {
        name: 'Crispy Onion Rings (8 Pcs)',
        description: 'Beer-style batter coated golden onion rings with smoky barbecue dip.',
        category: 'Sides',
        priceRs: 135,
        isVeg: true,
        prepMinutes: 10,
      },
      {
        name: 'Belgian Chocolate Milkshake',
        description: 'Rich cocoa ice-cream blend topped with dark chocolate shavings.',
        category: 'Shakes',
        priceRs: 165,
        isVeg: true,
        prepMinutes: 6,
      },
      {
        name: 'Classic Cold Coffee',
        description: 'Creamy chilled espresso shake with a hint of vanilla bean.',
        category: 'Shakes',
        priceRs: 140,
        isVeg: true,
        prepMinutes: 5,
      },
    ],
  },
  {
    email: 'demo.desserts@tomato.local',
    ownerName: 'Riya Demo Kitchen',
    name: 'Sugar & Crumb Bakery (Demo)',
    description: 'Freshly baked eggless cakes, chewy cookies, warm brownies, and handcrafted dessert jars.',
    cuisine: 'Desserts',
    cuisines: ['Desserts', 'Bakery', 'Beverages'],
    address: 'Sunder Nagar Market Lane, New Delhi',
    city: 'New Delhi',
    lat: 28.6024,
    lng: 77.2415,
    avgPrepMinutes: 14,
    deliveryFeeRs: 25,
    serviceRadiusKm: 8,
    dishes: [
      {
        name: 'Dutch Truffle Pastry',
        description: 'Moist dark chocolate sponge layered with silky 55% chocolate ganache (eggless).',
        category: 'Pastries',
        priceRs: 155,
        isVeg: true,
        prepMinutes: 6,
        addons: [{ id: 'choco-sauce', name: 'Warm Chocolate Drizzle', priceRs: 30 }],
      },
      {
        name: 'Salted Caramel Brownie',
        description: 'Dense fudgy walnut-free brownie topped with flaky sea salt caramel.',
        category: 'Brownies',
        priceRs: 135,
        isVeg: true,
        prepMinutes: 7,
      },
      {
        name: 'New York Baked Cheesecake Slice',
        description: 'Velvety vanilla bean cream cheese slice on a crisp buttered biscuit base.',
        category: 'Cheesecakes',
        priceRs: 215,
        isVeg: true,
        prepMinutes: 5,
        addons: [{ id: 'berry-compote', name: 'Strawberry Compote Cup', priceRs: 45 }],
      },
      {
        name: 'Biscoff Cream Jar',
        description: 'Layered spiced cookie butter mousse, whipped cream, and caramelized crumbs.',
        category: 'Dessert Jars',
        priceRs: 225,
        isVeg: true,
        prepMinutes: 5,
      },
      {
        name: 'Tiramisu Jar (Non-Alcoholic)',
        description: 'Espresso-soaked sponge layered with mascarpone cream and dusted cocoa.',
        category: 'Dessert Jars',
        priceRs: 210,
        isVeg: true,
        prepMinutes: 5,
      },
      {
        name: 'Sea-Salt Choco Chunk Cookies (3 Pcs)',
        description: 'Soft-centered brown butter cookies loaded with dark chocolate chunks.',
        category: 'Cookies',
        priceRs: 165,
        isVeg: true,
        prepMinutes: 6,
      },
      {
        name: 'Red Velvet Cupcake',
        description: 'Classic crimson cocoa sponge crowned with tangy cream cheese frosting.',
        category: 'Cupcakes',
        priceRs: 115,
        isVeg: true,
        prepMinutes: 5,
      },
      {
        name: 'Blueberry Muffin',
        description: 'Fluffy bakery muffin bursting with plump blueberries and streusel crumble.',
        category: 'Bakery',
        priceRs: 120,
        isVeg: true,
        prepMinutes: 5,
      },
      {
        name: 'Hazelnut Croissant',
        description: 'Flaky laminated butter pastry filled with roasted hazelnut praline.',
        category: 'Bakery',
        priceRs: 175,
        isVeg: true,
        prepMinutes: 7,
      },
      {
        name: 'Warm Hot Chocolate Flask',
        description: 'Velvety spiced dark hot chocolate served insulated with mini marshmallows.',
        category: 'Beverages',
        priceRs: 160,
        isVeg: true,
        prepMinutes: 6,
      },
    ],
  },
  {
    email: 'demo.healthy@tomato.local',
    ownerName: 'Nisha Demo Kitchen',
    name: 'GreenBowl Kitchen (Demo)',
    description: 'Balanced high-protein grain bowls, crisp salads, sourdough wraps, and cold-pressed juices.',
    cuisine: 'Healthy Meals',
    cuisines: ['Healthy Meals', 'Salads', 'Smoothies'],
    address: 'Lodhi Colony Main Market, New Delhi',
    city: 'New Delhi',
    lat: 28.5892,
    lng: 77.2248,
    avgPrepMinutes: 15,
    deliveryFeeRs: 25,
    serviceRadiusKm: 8,
    dishes: [
      {
        name: 'Peri-Peri Paneer Quinoa Bowl',
        description: 'Herb quinoa, grilled peri-peri paneer, roasted broccoli, corn, and yogurt dressing.',
        category: 'Protein Bowls',
        priceRs: 295,
        isVeg: true,
        prepMinutes: 14,
        addons: [
          { id: 'avocado-scoop', name: 'Add Fresh Avocado', priceRs: 75 },
          { id: 'roasted-seeds', name: 'Toasted Pumpkin Seeds', priceRs: 30 },
        ],
      },
      {
        name: 'Grilled Lemon Chicken Bowl',
        description: 'Brown rice, lemon-herb grilled chicken breast, cucumber salsa, and hummus.',
        category: 'Protein Bowls',
        priceRs: 335,
        isVeg: false,
        prepMinutes: 16,
      },
      {
        name: 'Mediterranean Chickpea Salad',
        description: 'Crisp greens, spiced roasted chickpeas, feta, cherry tomatoes, olives, and vinaigrette.',
        category: 'Salads',
        priceRs: 245,
        isVeg: true,
        prepMinutes: 10,
      },
      {
        name: 'Teriyaki Tofu & Edamame Bowl',
        description: 'Seared tofu cubes, steamed edamame, shredded carrots, and sesame-ginger dressing.',
        category: 'Protein Bowls',
        priceRs: 285,
        isVeg: true,
        prepMinutes: 15,
      },
      {
        name: 'Whole-Wheat Hummus Falafel Wrap',
        description: 'Crisp baked chickpea falafels wrapped with creamy hummus, pickles, and fresh lettuce.',
        category: 'Wraps',
        priceRs: 215,
        isVeg: true,
        prepMinutes: 12,
      },
      {
        name: 'Smoked Chicken Avocado Wrap',
        description: 'Shredded herb chicken with smashed avocado, baby spinach, and light mustard yogurt.',
        category: 'Wraps',
        priceRs: 265,
        isVeg: false,
        prepMinutes: 13,
      },
      {
        name: 'Greek Yogurt Berry Parfait',
        description: 'Thick strained yogurt layered with crunchy oat granola, chia seeds, and berries.',
        category: 'Breakfast',
        priceRs: 195,
        isVeg: true,
        prepMinutes: 6,
      },
      {
        name: 'Peanut Butter Banana Oat Jar',
        description: 'Overnight soaked rolled oats swirled with unsweetened peanut butter and banana.',
        category: 'Breakfast',
        priceRs: 180,
        isVeg: true,
        prepMinutes: 5,
      },
      {
        name: 'Roasted Tomato Basil Soup',
        description: 'Slow-roasted vine tomatoes blended smooth with fresh sweet basil and light olive oil.',
        category: 'Soups',
        priceRs: 175,
        isVeg: true,
        prepMinutes: 10,
      },
      {
        name: 'Cold-Pressed ABC Detox Juice',
        description: 'No-added-sugar apple, beetroot, and carrot cold-pressed fresh to order.',
        category: 'Beverages',
        priceRs: 135,
        isVeg: true,
        prepMinutes: 5,
      },
    ],
  },
];

/**
 * Idempotently seeds 8 clearly labeled fictional demonstration restaurants and their full menus.
 * Safe to run repeatedly; never duplicates rows and never mutates existing orders.
 */
export async function seedDemoMarketplace(): Promise<{ restaurantsCreated: number; dishesCreated: number }> {
  const db = getDb();
  const demoPasswordHash = hashPassword('TomatoDemo#2026!');
  let restaurantsCreated = 0;
  let dishesCreated = 0;

  for (const spec of DEMO_RESTAURANTS) {
    let [owner] = await db
      .select()
      .from(users)
      .where(eq(users.email, spec.email))
      .limit(1);

    if (!owner) {
      const [inserted] = await db
        .insert(users)
        .values({
          email: spec.email,
          passwordHash: demoPasswordHash,
          name: spec.ownerName,
          role: 'restaurant',
          defaultLat: spec.lat,
          defaultLng: spec.lng,
        })
        .returning();
      owner = inserted!;
    }

    let [restaurant] = await db
      .select()
      .from(restaurants)
      .where(eq(restaurants.ownerUserId, owner.id))
      .limit(1);

    const banner = restaurantBannerArt(spec.cuisine, spec.name);
    if (!restaurant) {
      const [inserted] = await db
        .insert(restaurants)
        .values({
          ownerUserId: owner.id,
          name: spec.name,
          description: spec.description,
          cuisinesJson: spec.cuisines,
          address: spec.address,
          city: spec.city,
          lat: spec.lat,
          lng: spec.lng,
          zoneId: `z_${spec.lat.toFixed(2)}_${spec.lng.toFixed(2)}`,
          isActive: true,
          isOpen: true,
          isDemo: true,
          imageUrl: banner,
          avgPrepMinutes: spec.avgPrepMinutes,
          deliveryFeeMinor: BigInt(Math.round(spec.deliveryFeeRs * 100)),
          serviceRadiusKm: spec.serviceRadiusKm,
        })
        .returning();
      restaurant = inserted!;
      restaurantsCreated += 1;
    }

    const existingItems = await db
      .select({ name: menuItems.name })
      .from(menuItems)
      .where(eq(menuItems.restaurantId, restaurant.id));
    const existingNames = new Set(existingItems.map((i) => i.name.toLowerCase()));

    for (let idx = 0; idx < spec.dishes.length; idx++) {
      const d = spec.dishes[idx]!;
      if (existingNames.has(d.name.toLowerCase())) continue;

      await db.insert(menuItems).values({
        restaurantId: restaurant.id,
        name: d.name,
        description: d.description,
        category: d.category,
        priceMinor: BigInt(Math.round(d.priceRs * 100)),
        imageUrl: dishThumbArt(spec.cuisine, d.name, d.isVeg),
        isVeg: d.isVeg,
        isAvailable: true,
        isArchived: false,
        prepMinutes: d.prepMinutes,
        addonsJson: toAddons(d.addons),
        sortOrder: idx,
      });
      dishesCreated += 1;
    }
  }

  return { restaurantsCreated, dishesCreated };
}
