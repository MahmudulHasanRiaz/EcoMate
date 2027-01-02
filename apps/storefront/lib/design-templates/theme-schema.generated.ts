/**
 * GENERATED from packages/theme-schema/schema.json by
 * scripts/generate-theme-schema.mjs — do not hand-edit.
 * Edit the canonical schema, then run the generator.
 */

export const MAX_SECTIONS = 20;
export const MAX_BLOCKS = 12;
export const MAX_DOCUMENT_BYTES = 65536;

export const TEMPLATE_IDS = [
  "classic",
  "essential",
  "food",
  "gur"
] as const;

export const PAGE_DEFS = [
  {
    "id": "home",
    "label": {
      "en": "Home",
      "bn": "হোম"
    },
    "previewPath": "/"
  },
  {
    "id": "product",
    "label": {
      "en": "Product",
      "bn": "পণ্য"
    },
    "previewPath": "/products"
  },
  {
    "id": "category",
    "label": {
      "en": "Category",
      "bn": "ক্যাটাগরি"
    },
    "previewPath": "/products"
  },
  {
    "id": "cart",
    "label": {
      "en": "Cart",
      "bn": "কার্ট"
    },
    "previewPath": "/cart"
  }
] as const;

export const TOKEN_KINDS = {
  "primary": {
    "kind": "color"
  },
  "primaryDark": {
    "kind": "color"
  },
  "accent": {
    "kind": "color"
  },
  "text": {
    "kind": "color"
  },
  "bg": {
    "kind": "color"
  },
  "border": {
    "kind": "color"
  },
  "radiusCardPx": {
    "kind": "range",
    "min": 0,
    "max": 24
  },
  "density": {
    "kind": "enum",
    "values": [
      "comfortable",
      "compact"
    ]
  },
  "fontFamily": {
    "kind": "enum",
    "values": [
      "Anek Bangla"
    ]
  }
} as const;

export const SECTION_DEFS = [
  {
    "type": "header",
    "variants": [
      "classic-bar",
      "search-first",
      "minimal-center",
      "mega-menu",
      "food-bar"
    ],
    "settings": {
      "showSearch": {
        "kind": "bool"
      },
      "showCategories": {
        "kind": "bool"
      },
      "sticky": {
        "kind": "bool"
      },
      "showContactWidget": {
        "kind": "bool"
      }
    },
    "landing": false,
    "pages": [],
    "label": {
      "en": "Header",
      "bn": "হেডার"
    }
  },
  {
    "type": "footer",
    "variants": [
      "classic",
      "compact-contact",
      "mega-links",
      "food"
    ],
    "settings": {
      "showContact": {
        "kind": "bool"
      },
      "showSocial": {
        "kind": "bool"
      }
    },
    "landing": false,
    "pages": [],
    "label": {
      "en": "Footer",
      "bn": "ফুটার"
    }
  },
  {
    "type": "hero",
    "variants": [
      "slideshow",
      "split",
      "search-hero",
      "banner-strip",
      "none",
      "timeline"
    ],
    "settings": {
      "heading": {
        "kind": "text",
        "max": 120
      },
      "subheading": {
        "kind": "text",
        "max": 240
      },
      "ctaLabel": {
        "kind": "text",
        "max": 60
      },
      "ctaHref": {
        "kind": "href"
      },
      "imageRef": {
        "kind": "imageRef"
      }
    },
    "landing": true,
    "pages": [
      "home"
    ],
    "label": {
      "en": "Hero",
      "bn": "হিরো"
    }
  },
  {
    "type": "category",
    "variants": [
      "image-row",
      "grid-icons",
      "chips-scroll",
      "mega-grid",
      "snap-row"
    ],
    "settings": {
      "heading": {
        "kind": "text",
        "max": 120
      },
      "limit": {
        "kind": "range",
        "min": 1,
        "max": 24
      }
    },
    "landing": true,
    "pages": [
      "home",
      "product",
      "category"
    ],
    "label": {
      "en": "Categories",
      "bn": "ক্যাটাগরি"
    }
  },
  {
    "type": "product-rail",
    "variants": [
      "carousel",
      "grid",
      "list-compact",
      "featured-large",
      "food-grid"
    ],
    "settings": {
      "heading": {
        "kind": "text",
        "max": 120
      },
      "source": {
        "kind": "enum",
        "values": [
          "featured",
          "new_arrivals",
          "popular",
          "category",
          "manual"
        ]
      },
      "productSlugs": {
        "kind": "text",
        "max": 1000
      },
      "categoryId": {
        "kind": "ref"
      },
      "limit": {
        "kind": "range",
        "min": 1,
        "max": 24
      },
      "columns": {
        "kind": "range",
        "min": 2,
        "max": 5
      },
      "categorySlug": {
        "kind": "text",
        "max": 120
      }
    },
    "landing": true,
    "pages": [
      "home",
      "product",
      "category",
      "cart"
    ],
    "label": {
      "en": "Products",
      "bn": "পণ্য"
    }
  },
  {
    "type": "product-card",
    "variants": [
      "fashion-large",
      "compact-price",
      "list-row",
      "badge-heavy",
      "food"
    ],
    "settings": {
      "showBadge": {
        "kind": "bool"
      },
      "showRating": {
        "kind": "bool"
      }
    },
    "landing": false,
    "pages": [],
    "label": {
      "en": "Product card",
      "bn": "পণ্যের কার্ড"
    }
  },
  {
    "type": "banner",
    "variants": [
      "full-bleed",
      "split-2",
      "strip"
    ],
    "settings": {
      "heading": {
        "kind": "text",
        "max": 120
      },
      "imageRef": {
        "kind": "imageRef"
      },
      "href": {
        "kind": "href"
      },
      "subheading": {
        "kind": "text",
        "max": 240
      },
      "imageRefMobile": {
        "kind": "imageRef"
      }
    },
    "blockSettings": {
      "heading": {
        "kind": "text",
        "max": 120
      },
      "imageRef": {
        "kind": "imageRef"
      },
      "href": {
        "kind": "href"
      },
      "subheading": {
        "kind": "text",
        "max": 240
      },
      "imageRefMobile": {
        "kind": "imageRef"
      }
    },
    "landing": true,
    "pages": [
      "home",
      "product",
      "category",
      "cart"
    ],
    "label": {
      "en": "Banner",
      "bn": "ব্যানার"
    },
    "acceptsBlocks": [
      "banner-tile"
    ]
  },
  {
    "type": "brand-row",
    "variants": [
      "classic-brands",
      "logo-strip"
    ],
    "settings": {
      "heading": {
        "kind": "text",
        "max": 120
      }
    },
    "landing": false,
    "pages": [
      "home",
      "category"
    ],
    "label": {
      "en": "Brands",
      "bn": "ব্র্যান্ড"
    }
  },
  {
    "type": "combo-deals",
    "variants": [
      "classic-combo",
      "grid"
    ],
    "settings": {
      "heading": {
        "kind": "text",
        "max": 120
      }
    },
    "landing": false,
    "pages": [
      "home",
      "product",
      "cart"
    ],
    "label": {
      "en": "Combos",
      "bn": "কম্বো"
    }
  },
  {
    "type": "testimonials",
    "variants": [
      "classic",
      "cards"
    ],
    "settings": {
      "heading": {
        "kind": "text",
        "max": 120
      }
    },
    "landing": true,
    "pages": [
      "home",
      "product",
      "cart"
    ],
    "label": {
      "en": "Reviews",
      "bn": "রিভিউ"
    }
  },
  {
    "type": "faq",
    "variants": [
      "accordion",
      "list"
    ],
    "settings": {
      "heading": {
        "kind": "text",
        "max": 120
      }
    },
    "blockSettings": {
      "question": {
        "kind": "text",
        "max": 200
      },
      "answer": {
        "kind": "text",
        "max": 1000
      }
    },
    "landing": true,
    "pages": [
      "home",
      "product",
      "category",
      "cart"
    ],
    "label": {
      "en": "FAQ",
      "bn": "জিজ্ঞাসা"
    },
    "acceptsBlocks": [
      "faq-item"
    ]
  },
  {
    "type": "rich-text",
    "variants": [
      "plain",
      "centered"
    ],
    "settings": {
      "heading": {
        "kind": "text",
        "max": 120
      },
      "body": {
        "kind": "text",
        "max": 2000
      }
    },
    "landing": true,
    "pages": [
      "home",
      "product",
      "category",
      "cart"
    ],
    "label": {
      "en": "Text",
      "bn": "লেখা"
    },
    "blockSettings": {
      "heading": {
        "kind": "text",
        "max": 120
      },
      "body": {
        "kind": "text",
        "max": 2000
      },
      "question": {
        "kind": "text",
        "max": 200
      },
      "answer": {
        "kind": "text",
        "max": 1000
      },
      "label": {
        "kind": "text",
        "max": 60
      },
      "href": {
        "kind": "href"
      }
    },
    "acceptsBlocks": [
      "text-block",
      "cta-block",
      "faq-item"
    ]
  },
  {
    "type": "newsletter",
    "variants": [
      "inline",
      "card"
    ],
    "settings": {
      "heading": {
        "kind": "text",
        "max": 120
      },
      "buttonLabel": {
        "kind": "text",
        "max": 60
      }
    },
    "landing": false,
    "pages": [
      "home",
      "category",
      "cart"
    ],
    "label": {
      "en": "Newsletter",
      "bn": "নিউজলেটার"
    }
  },
  {
    "type": "order-form",
    "variants": [
      "cod"
    ],
    "settings": {
      "productId": {
        "kind": "ref"
      },
      "showNote": {
        "kind": "bool"
      },
      "showEmail": {
        "kind": "bool"
      }
    },
    "landing": true,
    "pages": [],
    "label": {
      "en": "Order form",
      "bn": "অর্ডার ফর্ম"
    }
  },
  {
    "type": "checkout",
    "variants": [
      "classic-split",
      "single-column",
      "summary-first"
    ],
    "settings": {
      "popup": {
        "kind": "enum",
        "values": [
          "center",
          "bottom-sheet",
          "full-screen"
        ]
      },
      "mode": {
        "kind": "enum",
        "values": [
          "page",
          "popup"
        ]
      }
    },
    "landing": false,
    "pages": [],
    "label": {
      "en": "Checkout",
      "bn": "চেকআউট"
    }
  },
  {
    "type": "product-main",
    "variants": [
      "classic"
    ],
    "settings": {},
    "landing": false,
    "pages": [
      "product"
    ],
    "engine": true,
    "label": {
      "en": "Product",
      "bn": "পণ্য"
    }
  },
  {
    "type": "category-main",
    "variants": [
      "classic"
    ],
    "settings": {},
    "landing": false,
    "pages": [
      "category"
    ],
    "engine": true,
    "label": {
      "en": "Category",
      "bn": "ক্যাটাগরি"
    }
  },
  {
    "type": "cart-main",
    "variants": [
      "classic"
    ],
    "settings": {},
    "landing": false,
    "pages": [
      "cart"
    ],
    "engine": true,
    "label": {
      "en": "Cart",
      "bn": "কার্ট"
    }
  }
] as const;

export const BLOCK_DEFS = [
  {
    "type": "faq-item",
    "settings": {
      "question": {
        "kind": "text",
        "max": 200
      },
      "answer": {
        "kind": "text",
        "max": 1000
      }
    },
    "label": {
      "en": "Question",
      "bn": "প্রশ্ন"
    }
  },
  {
    "type": "banner-tile",
    "settings": {
      "heading": {
        "kind": "text",
        "max": 120
      },
      "imageRef": {
        "kind": "imageRef"
      },
      "href": {
        "kind": "href"
      }
    },
    "label": {
      "en": "Banner tile",
      "bn": "ব্যানার টাইল"
    }
  },
  {
    "type": "text-block",
    "settings": {
      "heading": {
        "kind": "text",
        "max": 120
      },
      "body": {
        "kind": "text",
        "max": 2000
      }
    },
    "label": {
      "en": "Text block",
      "bn": "লেখা ব্লক"
    }
  },
  {
    "type": "cta-block",
    "settings": {
      "label": {
        "kind": "text",
        "max": 60
      },
      "href": {
        "kind": "href"
      }
    },
    "label": {
      "en": "Button",
      "bn": "বাটন"
    }
  }
] as const;

export const LEGACY_BLOCK_TYPE = {
  "faq": "faq-item",
  "banner": "banner-tile"
} as const;

export const DEFAULT_DOCUMENTS = {
  "classic": {
    "schema": 1,
    "docType": "theme",
    "templateId": "classic",
    "templateVersion": "1.0.0",
    "revision": 0,
    "tokens": {
      "density": "comfortable",
      "fontFamily": "Anek Bangla"
    },
    "header": {
      "variant": "classic-bar",
      "settings": {
        "showSearch": true
      }
    },
    "footer": {
      "variant": "classic",
      "settings": {}
    },
    "productCard": {
      "variant": "fashion-large",
      "settings": {}
    },
    "checkout": {
      "variant": "classic-split",
      "settings": {
        "popup": "center",
        "mode": "page"
      }
    },
    "sections": [
      {
        "id": "hero",
        "type": "hero",
        "variant": "slideshow",
        "enabled": true,
        "settings": {}
      },
      {
        "id": "categories",
        "type": "category",
        "variant": "image-row",
        "enabled": true,
        "settings": {}
      },
      {
        "id": "featured",
        "type": "product-rail",
        "variant": "grid",
        "enabled": true,
        "settings": {
          "heading": "Featured Products",
          "source": "featured",
          "limit": 4,
          "columns": 4
        }
      },
      {
        "id": "brands",
        "type": "brand-row",
        "variant": "classic-brands",
        "enabled": true,
        "settings": {}
      },
      {
        "id": "new-arrivals",
        "type": "product-rail",
        "variant": "grid",
        "enabled": true,
        "settings": {
          "heading": "New Arrivals",
          "source": "new_arrivals",
          "limit": 4,
          "columns": 4
        }
      },
      {
        "id": "combos",
        "type": "combo-deals",
        "variant": "classic-combo",
        "enabled": true,
        "settings": {}
      },
      {
        "id": "popular",
        "type": "product-rail",
        "variant": "grid",
        "enabled": true,
        "settings": {
          "heading": "Popular Items",
          "source": "popular",
          "limit": 4,
          "columns": 4
        }
      },
      {
        "id": "reviews",
        "type": "testimonials",
        "variant": "classic",
        "enabled": true,
        "settings": {}
      }
    ],
    "pages": {
      "product": {
        "sections": [
          {
            "id": "product-main",
            "type": "product-main",
            "variant": "classic",
            "enabled": true,
            "settings": {}
          }
        ]
      },
      "category": {
        "sections": [
          {
            "id": "category-main",
            "type": "category-main",
            "variant": "classic",
            "enabled": true,
            "settings": {}
          }
        ]
      },
      "cart": {
        "sections": [
          {
            "id": "cart-main",
            "type": "cart-main",
            "variant": "classic",
            "enabled": true,
            "settings": {}
          }
        ]
      }
    }
  },
  "essential": {
    "schema": 1,
    "docType": "theme",
    "templateId": "essential",
    "templateVersion": "1.0.0",
    "revision": 0,
    "tokens": {
      "density": "compact",
      "fontFamily": "Anek Bangla"
    },
    "header": {
      "variant": "search-first",
      "settings": {
        "showSearch": true
      }
    },
    "footer": {
      "variant": "classic",
      "settings": {}
    },
    "productCard": {
      "variant": "compact-price",
      "settings": {}
    },
    "checkout": {
      "variant": "classic-split",
      "settings": {
        "popup": "center",
        "mode": "page"
      }
    },
    "sections": [
      {
        "id": "categories",
        "type": "category",
        "variant": "grid-icons",
        "enabled": true,
        "settings": {
          "limit": 12
        }
      },
      {
        "id": "featured",
        "type": "product-rail",
        "variant": "grid",
        "enabled": true,
        "settings": {
          "heading": "Featured Products",
          "source": "featured",
          "limit": 10,
          "columns": 5
        }
      },
      {
        "id": "hero",
        "type": "hero",
        "variant": "slideshow",
        "enabled": true,
        "settings": {}
      },
      {
        "id": "combos",
        "type": "combo-deals",
        "variant": "classic-combo",
        "enabled": true,
        "settings": {}
      }
    ],
    "pages": {
      "product": {
        "sections": [
          {
            "id": "product-main",
            "type": "product-main",
            "variant": "classic",
            "enabled": true,
            "settings": {}
          }
        ]
      },
      "category": {
        "sections": [
          {
            "id": "category-main",
            "type": "category-main",
            "variant": "classic",
            "enabled": true,
            "settings": {}
          }
        ]
      },
      "cart": {
        "sections": [
          {
            "id": "cart-main",
            "type": "cart-main",
            "variant": "classic",
            "enabled": true,
            "settings": {}
          }
        ]
      }
    }
  },
  "food": {
    "schema": 1,
    "docType": "theme",
    "templateId": "food",
    "templateVersion": "1.0.0",
    "revision": 0,
    "tokens": {
      "density": "comfortable",
      "fontFamily": "Anek Bangla"
    },
    "header": {
      "variant": "food-bar",
      "settings": {
        "showSearch": true,
        "showCategories": true,
        "sticky": true,
        "showContactWidget": false
      }
    },
    "footer": {
      "variant": "food",
      "settings": {
        "showContact": false,
        "showSocial": true
      }
    },
    "productCard": {
      "variant": "food",
      "settings": {
        "showBadge": true
      }
    },
    "checkout": {
      "variant": "single-column",
      "settings": {
        "popup": "bottom-sheet",
        "mode": "popup"
      }
    },
    "sections": [
      {
        "id": "hero",
        "type": "hero",
        "variant": "timeline",
        "enabled": true,
        "settings": {
          "heading": "খেজুরের\nখাঁটি গুড়",
          "subheading": "শীতের ভোরের রস, মাটির চুলায় জ্বাল।",
          "ctaLabel": "অর্ডার করুন",
          "ctaHref": "/category/jaggery"
        }
      },
      {
        "id": "categories",
        "type": "category",
        "variant": "snap-row",
        "enabled": true,
        "settings": {
          "heading": "আমাদের ক্যাটাগরিসমূহ",
          "limit": 8
        }
      },
      {
        "id": "best-sellers",
        "type": "product-rail",
        "variant": "food-grid",
        "enabled": true,
        "settings": {
          "heading": "BEST SELLERS-সবচেয়ে জনপ্রিয়",
          "source": "popular",
          "limit": 6,
          "columns": 4
        }
      },
      {
        "id": "new-arrivals",
        "type": "product-rail",
        "variant": "food-grid",
        "enabled": true,
        "settings": {
          "heading": "NEWLY ADDED-আমাদের নতুন পণ্য",
          "source": "new_arrivals",
          "limit": 4,
          "columns": 4
        }
      },
      {
        "id": "cat-homemade",
        "type": "product-rail",
        "variant": "food-grid",
        "enabled": true,
        "settings": {
          "heading": "Homemade-হোমমেড",
          "source": "category",
          "limit": 4,
          "columns": 4,
          "categorySlug": "homemade"
        }
      },
      {
        "id": "cat-functional-food",
        "type": "product-rail",
        "variant": "food-grid",
        "enabled": true,
        "settings": {
          "heading": "Functional Food-ফাংশনাল ফুড",
          "source": "category",
          "limit": 4,
          "columns": 4,
          "categorySlug": "functional-food"
        }
      },
      {
        "id": "cat-honey",
        "type": "product-rail",
        "variant": "food-grid",
        "enabled": true,
        "settings": {
          "heading": "Honey-মধু",
          "source": "category",
          "limit": 4,
          "columns": 4,
          "categorySlug": "honey"
        }
      },
      {
        "id": "banner",
        "type": "banner",
        "variant": "full-bleed",
        "enabled": true,
        "settings": {
          "heading": "PURE GHEE",
          "subheading": "উন্নত মানের দুধ থেকে তৈরি, সমৃদ্ধ স্বাদ ও সুগন্ধের খাঁটি ঘি",
          "imageRef": "/templates/food/banner-ghee-d.webp",
          "imageRefMobile": "/templates/food/banner-ghee-m.webp",
          "href": "/products/pure-ghee"
        }
      },
      {
        "id": "cat-oil-and-ghee",
        "type": "product-rail",
        "variant": "food-grid",
        "enabled": true,
        "settings": {
          "heading": "Oil & Ghee-তেল ও ঘি",
          "source": "category",
          "limit": 4,
          "columns": 4,
          "categorySlug": "oil-and-ghee"
        }
      },
      {
        "id": "cat-jaggery",
        "type": "product-rail",
        "variant": "food-grid",
        "enabled": true,
        "settings": {
          "heading": "Jaggery-গুড়",
          "source": "category",
          "limit": 4,
          "columns": 4,
          "categorySlug": "jaggery"
        }
      },
      {
        "id": "banner-blackseed",
        "type": "banner",
        "variant": "full-bleed",
        "enabled": true,
        "settings": {
          "heading": "BLACK SEED MIX",
          "subheading": "প্রাকৃতিক কালোজিরার গুণে তৈরি, অনন্য স্বাদ ও পুষ্টিগুণে ভরপুর স্বাস্থ্যকর মিশ্রণ",
          "imageRef": "/templates/food/banner-blackseed-d.webp",
          "imageRefMobile": "/templates/food/banner-blackseed-m.webp",
          "href": "/products/kalojira-mixed"
        }
      },
      {
        "id": "cat-semai",
        "type": "product-rail",
        "variant": "food-grid",
        "enabled": true,
        "settings": {
          "heading": "Semai-সেমাই",
          "source": "category",
          "limit": 4,
          "columns": 4,
          "categorySlug": "semai"
        }
      },
      {
        "id": "cat-nuts-and-seeds",
        "type": "product-rail",
        "variant": "food-grid",
        "enabled": true,
        "settings": {
          "heading": "Nuts & Seeds-বাদাম ও বীজ",
          "source": "category",
          "limit": 4,
          "columns": 4,
          "categorySlug": "nuts-and-seeds"
        }
      }
    ],
    "pages": {
      "product": {
        "sections": [
          {
            "id": "product-main",
            "type": "product-main",
            "variant": "classic",
            "enabled": true,
            "settings": {}
          }
        ]
      },
      "category": {
        "sections": [
          {
            "id": "category-main",
            "type": "category-main",
            "variant": "classic",
            "enabled": true,
            "settings": {}
          }
        ]
      },
      "cart": {
        "sections": [
          {
            "id": "cart-main",
            "type": "cart-main",
            "variant": "classic",
            "enabled": true,
            "settings": {}
          }
        ]
      }
    }
  },
  "gur": {
    "schema": 1,
    "docType": "theme",
    "templateId": "gur",
    "templateVersion": "1.0.0",
    "revision": 0,
    "tokens": {
      "density": "comfortable",
      "fontFamily": "Anek Bangla"
    },
    "header": {
      "variant": "food-bar",
      "settings": {
        "showSearch": true,
        "showCategories": true,
        "sticky": true
      }
    },
    "footer": {
      "variant": "food",
      "settings": {
        "showContact": true,
        "showSocial": true
      }
    },
    "productCard": {
      "variant": "food",
      "settings": {
        "showBadge": true
      }
    },
    "checkout": {
      "variant": "single-column",
      "settings": {
        "popup": "bottom-sheet",
        "mode": "page"
      }
    },
    "sections": [
      {
        "id": "hero",
        "type": "hero",
        "variant": "timeline",
        "enabled": true,
        "settings": {
          "heading": "খাঁটি খাবার, সরাসরি আপনার ঘরে",
          "subheading": "ভেজালমুক্ত ও নিরাপদ খাবার প্রতিটি ঘরে পৌঁছে দেওয়াই আমাদের লক্ষ্য। ক্যাশ অন ডেলিভারিতে সারাদেশে অর্ডার করুন।",
          "ctaLabel": "এখনই অর্ডার করুন",
          "ctaHref": "/products"
        }
      },
      {
        "id": "categories",
        "type": "category",
        "variant": "snap-row",
        "enabled": true,
        "settings": {
          "heading": "ক্যাটাগরি থেকে বেছে নিন",
          "limit": 12
        }
      },
      {
        "id": "best-sellers",
        "type": "product-rail",
        "variant": "food-grid",
        "enabled": true,
        "settings": {
          "heading": "সবচেয়ে জনপ্রিয়",
          "source": "popular",
          "limit": 8,
          "columns": 4
        }
      },
      {
        "id": "banner",
        "type": "banner",
        "variant": "full-bleed",
        "enabled": true,
        "settings": {
          "heading": "সরাসরি উৎস থেকে, মাঝখানে কেউ নেই",
          "href": "/products"
        }
      },
      {
        "id": "new-arrivals",
        "type": "product-rail",
        "variant": "food-grid",
        "enabled": true,
        "settings": {
          "heading": "নতুন এসেছে",
          "source": "new_arrivals",
          "limit": 8,
          "columns": 4
        }
      },
      {
        "id": "editorial",
        "type": "rich-text",
        "variant": "centered",
        "enabled": true,
        "settings": {
          "heading": "কেন আমাদের খাবার?",
          "body": "আমরা নিজেরা উৎস থেকে সংগ্রহ করি, যাচাই করে প্যাক করি, তারপর আপনার দরজায় পৌঁছে দিই। কোনো ভেজাল নয়, কোনো লুকোচুরি নয় — যা দেখছেন, ঠিক সেটাই পাবেন।"
        }
      },
      {
        "id": "featured",
        "type": "product-rail",
        "variant": "food-grid",
        "enabled": true,
        "settings": {
          "heading": "বিশেষ সংগ্রহ",
          "source": "featured",
          "limit": 8,
          "columns": 4
        }
      },
      {
        "id": "reviews",
        "type": "testimonials",
        "variant": "cards",
        "enabled": true,
        "settings": {
          "heading": "ক্রেতারা যা বলছেন"
        }
      },
      {
        "id": "faq",
        "type": "faq",
        "variant": "accordion",
        "enabled": true,
        "settings": {
          "heading": "সাধারণ জিজ্ঞাসা"
        },
        "blocks": [
          {
            "question": "ডেলিভারি পেতে কতদিন লাগবে?",
            "answer": "ঢাকার ভিতরে সাধারণত ১–২ দিন, ঢাকার বাইরে ২–৩ দিন। অর্ডারের পর আমরা ফোনে নিশ্চিত করে পাঠিয়ে দিই।"
          },
          {
            "question": "পেমেন্ট কীভাবে করব?",
            "answer": "ক্যাশ অন ডেলিভারি — পণ্য হাতে পেয়ে মূল্য পরিশোধ করুন।"
          },
          {
            "question": "পণ্যে সমস্যা থাকলে কী হবে?",
            "answer": "ডেলিভারির সময় পণ্য যাচাই করে নিন। কোনো সমস্যা থাকলে সঙ্গে সঙ্গে আমাদের জানান, আমরা সমাধান করে দেব।"
          }
        ]
      }
    ],
    "pages": {
      "product": {
        "sections": [
          {
            "id": "product-main",
            "type": "product-main",
            "variant": "classic",
            "enabled": true,
            "settings": {}
          }
        ]
      },
      "category": {
        "sections": [
          {
            "id": "category-main",
            "type": "category-main",
            "variant": "classic",
            "enabled": true,
            "settings": {}
          }
        ]
      },
      "cart": {
        "sections": [
          {
            "id": "cart-main",
            "type": "cart-main",
            "variant": "classic",
            "enabled": true,
            "settings": {}
          }
        ]
      }
    }
  }
} as const;
