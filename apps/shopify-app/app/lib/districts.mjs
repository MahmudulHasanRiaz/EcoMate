// Bangladesh districts/thanas — converted compactly from EcoMate
// Custom Store starter src/features/checkout/districts.ts
// (64 districts; upazilas + metropolitan thanas, source credited there:
// @bangladeshi/bangladesh-address v3.1.0, MIT). Pipe-joined thana
// lists keep this module small; served to the COD popup via
// GET /api/cod/districts so the theme asset carries no copy.

export const DISTRICT_THANAS = {
  "Dhaka": "Mirpur|Uttara|Mohammadpur|Dhanmondi|Gulshan|Banani|Badda|Motijheel|Jatrabari|Tejgaon|Rampura|Khilgaon|Pallabi|Kafrul|Shyampur|Demra|Hazaribagh|Lalbagh|Wari|Kotwali|Ramna|Shahbagh|Airport|Cantonment|Khilkhet|Vatara|Adabor|Sher-e-Bangla Nagar|Sutrapur|Sabujbagh|Dhamrai|Dohar|Keraniganj|Nawabganj|Savar",
  "Bagerhat": "Bagerhat Sadar|Chitalmari|Fakirhat|Kachua|Mollahat|Mongla|Morrelganj|Rampal|Sarankhola",
  "Bandarban": "Bandarban Sadar|Alikadam|Lama|Naikhongchhari|Rowangchhari|Ruma|Thanchi",
  "Barguna": "Barguna Sadar|Amtali|Bamna|Betagi|Patharghata|Taltali",
  "Barishal": "Barishal Sadar|Agailjhara|Babuganj|Bakerganj|Banaripara|Gaurnadi|Hizla|Mehendiganj|Muladi|Wazirpur",
  "Bhola": "Bhola Sadar|Burhanuddin|Char Fasson|Daulatkhan|Lalmohan|Manpura|Tazumuddin",
  "Bogura": "Bogura Sadar|Adamdighi|Dhunat|Dhupchanchia|Gabtali|Kahaloo|Mokamtola|Nandigram|Sariakandi|Shajahanpur|Sherpur|Shibganj|Sonatala",
  "Brahmanbaria": "Brahmanbaria Sadar|Akhaura|Ashuganj|Bancharampur|Bijoynagar|Kasba|Nabinagar|Nasirnagar|Sarail",
  "Chandpur": "Chandpur Sadar|Faridganj|Haimchar|Haziganj|Kachua|Matlab Dakkhin|Matlab Uttar|Shahrasti",
  "Chapainawabganj": "Chapainawabganj Sadar|Bholahat|Gomastapur|Nachole|Shibganj",
  "Chattogram": "Kotwali|Pahartali|Double Mooring|Panchlaish|Chandgaon|Bayazid|Halishahar|Patenga|Bakalia|Chawkbazar|Khulshi|Akbar Shah|Sadarghat|Bandar|EPZ|Anwara|Banshkhali|Boalkhali|Chandanaish|Fatikchhari|Hathazari|Lohagara|Mirsharai|Patiya|Rangunia|Raozan|Sandwip|Satkania|Sitakunda|Karnaphuli",
  "Chuadanga": "Chuadanga Sadar|Alamdanga|Damurhuda|Jibannagar",
  "Cox's Bazar": "Cox's Bazar Sadar|Chakaria|Eidgaon|Kutubdia|Maheshkhali|Pekua|Ramu|Teknaf|Ukhia",
  "Cumilla": "Cumilla Sadar|Barura|Brahmanpara|Burichang|Chandina|Chauddagram|Cumilla Sadar Dakshin|Daudkandi|Debidwar|Homna|Laksam|Lalmai|Meghna|Monohorgonj|Muradnagar|Nangalkot|Titas",
  "Dinajpur": "Dinajpur Sadar|Biral|Birampur|Birganj|Bochaganj|Chirirbandar|Ghoraghat|Hakimpur|Kaharole|Khansama|Nawabganj|Parbatipur|Phulbari",
  "Faridpur": "Faridpur Sadar|Alfadanga|Bhanga|Boalmari|Charbhadrasan|Madhukhali|Nagarkanda|Sadarpur|Shaltha",
  "Feni": "Feni Sadar|Chagalnaiya|Daganbhuiyan|Fulgazi|Parshuram|Sonagazi",
  "Gaibandha": "Gaibandha Sadar|Fulchhari|Gobindaganj|Palashbari|Sadullapur|Saghata|Sundarganj",
  "Gazipur": "Gazipur Sadar|Kaliakair|Kaliganj|Kapasia|Sreepur|Tongi East|Tongi West",
  "Gopalganj": "Gopalganj Sadar|Kashiani|Kotalipara|Muksudpur|Tungipara",
  "Habiganj": "Habiganj Sadar|Ajmiriganj|Bahubal|Baniachang|Chunarughat|Lakhai|Madhabpur|Nabiganj|Shayestaganj",
  "Jamalpur": "Jamalpur Sadar|Baksiganj|Dewanganj|Islampur|Madarganj|Melandaha|Sarishabari",
  "Jashore": "Jashore Sadar|Abhaynagar|Bagherpara|Chaugachha|Jhikargachha|Keshabpur|Manirampur|Sharsha",
  "Jhalokati": "Jhalokati Sadar|Kathalia|Nalchity|Rajapur",
  "Jhenaidah": "Jhenaidah Sadar|Harinakunda|Kaliganj|Kotchandpur|Maheshpur|Shailkupa",
  "Joypurhat": "Joypurhat Sadar|Akkelpur|Kalai|Khetlal|Panchbibi",
  "Khagrachhari": "Khagrachhari Sadar|Dighinala|Guimara|Lakshmichhari|Mahalchhari|Manikchhari|Matiranga|Panchhari|Ramgarh",
  "Khulna": "Khulna Sadar|Aranghata|Batiaghata|Dacope|Daulatpur|Dighalia|Dumuria|Harintana|Khalishpur|Khan Jahan Ali|Koyra|Labanchora|Paikgachha|Phultala|Rupsa|Sonadanga|Terokhada",
  "Kishoreganj": "Kishoreganj Sadar|Astagram|Bajitpur|Bhairab|Hossainpur|Itna|Karimganj|Katiadi|Kuliarchar|Mithamain|Nikli|Pakundia|Tarail",
  "Kurigram": "Kurigram Sadar|Bhurungamari|Char Rajibpur|Chilmari|Nageshwari|Phulbari|Rajarhat|Rowmari|Ulipur",
  "Kushtia": "Kushtia Sadar|Bheramara|Daulatpur|Khoksa|Kumarkhali|Mirpur",
  "Lakshmipur": "Lakshmipur Sadar|Kamalnagar|Raipur|Ramganj|Ramgati",
  "Lalmonirhat": "Lalmonirhat Sadar|Aditmari|Hatibandha|Kaliganj|Patgram",
  "Madaripur": "Madaripur Sadar|Dasar|Kalkini|Rajoir|Shibchar",
  "Magura": "Magura Sadar|Mohammadpur|Shalikha|Sreepur",
  "Manikganj": "Manikganj Sadar|Daulatpur|Ghior|Harirampur|Saturia|Shibalaya|Singair",
  "Meherpur": "Meherpur Sadar|Gangni|Mujibnagar",
  "Moulvibazar": "Moulvibazar Sadar|Barlekha|Juri|Kamalganj|Kulaura|Rajnagar|Sreemangal",
  "Munshiganj": "Munshiganj Sadar|Gazaria|Lohajang|Sirajdikhan|Sreenagar|Tongibari",
  "Mymensingh": "Mymensingh Sadar|Bhaluka|Dhobaura|Fulbaria|Gaffargaon|Gauripur|Haluaghat|Ishwarganj|Muktagachha|Nandail|Phulpur|Tarakanda|Trishal",
  "Naogaon": "Naogaon Sadar|Atrai|Badalgachhi|Dhamoirhat|Manda|Mohadevpur|Niamatpur|Patnitala|Porsha|Raninagar|Sapahar",
  "Narail": "Narail Sadar|Kalia|Lohagara",
  "Narayanganj": "Narayanganj Sadar|Araihazar|Bandar|Fatullah|Rupganj|Siddhirganj|Sonargaon",
  "Narsingdi": "Narsingdi Sadar|Belabo|Monohardi|Palash|Raipura|Shibpur",
  "Natore": "Natore Sadar|Bagatipara|Baraigram|Gurudaspur|Lalpur|Naldanga|Singra",
  "Netrokona": "Netrokona Sadar|Atpara|Barhatta|Durgapur|Kalmakanda|Kendua|Khaliajuri|Madan|Mohanganj|Purbadhala",
  "Nilphamari": "Nilphamari Sadar|Dimla|Domar|Jaldhaka|Kishoreganj|Saidpur",
  "Noakhali": "Noakhali Sadar|Begumganj|Chatkhil|Companyganj|Hatia|Kabirhat|Senbagh|Sonaimuri|Subarnachar",
  "Pabna": "Pabna Sadar|Atgharia|Bera|Bhangura|Chatmohar|Faridpur|Ishwardi|Santhia|Sujanagar",
  "Panchagarh": "Panchagarh Sadar|Atwari|Boda|Debiganj|Tetulia",
  "Patuakhali": "Patuakhali Sadar|Bauphal|Dashmina|Dumki|Galachipa|Kalapara|Mirzaganj|Rangabali",
  "Pirojpur": "Pirojpur Sadar|Bhandaria|Kaukhali|Mathbaria|Nazirpur|Nesarabad|Zianagar",
  "Rajbari": "Rajbari Sadar|Baliakandi|Goalandaghat|Kalukhali|Pangsha",
  "Rajshahi": "Bagha|Bagmara|Boalia|Charghat|Durgapur|Godagari|Mohanpur|Motihar|Paba|Puthia|Rajpara|Shah Makhdum|Tanore",
  "Rangamati": "Rangamati Sadar|Bagaichhari|Barkal|Belaichhari|Juraichhari|Kaptai|Kaukhali|Langadu|Nannerchar|Rajasthali",
  "Rangpur": "Rangpur Sadar|Badarganj|Gangachara|Kaunia|Mithapukur|Pirgachha|Pirganj|Taraganj",
  "Satkhira": "Satkhira Sadar|Assasuni|Debhata|Kalaroa|Kaliganj|Shyamnagar|Tala",
  "Shariatpur": "Shariatpur Sadar|Bhedarganj|Damudya|Gosairhat|Jajira|Naria",
  "Sherpur": "Sherpur Sadar|Jhenaigati|Nakla|Nalitabari|Sreebardi",
  "Sirajganj": "Sirajganj Sadar|Belkuchi|Chauhali|Kamarkhanda|Kazipur|Raiganj|Shahjadpur|Tarash|Ullahpara",
  "Sunamganj": "Sunamganj Sadar|Bishwambharpur|Chhatak|Derai|Dharmapasha|Dowarabazar|Jagannathpur|Jamalganj|Madhyanagar|Shantiganj|Sulla|Tahirpur",
  "Sylhet": "Sylhet Sadar|Balaganj|Beanibazar|Bishwanath|Companiganj|Dakshin Surma|Fenchuganj|Golapganj|Gowainghat|Jaintiapur|Kanaighat|Osmaninagar|Zakiganj",
  "Tangail": "Tangail Sadar|Basail|Bhuapur|Delduar|Dhanbari|Ghatail|Gopalpur|Kalihati|Madhupur|Mirzapur|Nagarpur|Sakhipur",
  "Thakurgaon": "Thakurgaon Sadar|Baliadangi|Haripur|Pirganj|Ranisankail",
};

export const DISTRICTS = Object.keys(DISTRICT_THANAS);

const norm = (v) => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/** Canonical district spelling, or null. Case/space-insensitive. */
export function canonicalDistrict(raw) {
  const wanted = norm(raw);
  if (!wanted) return null;
  return DISTRICTS.find((d) => norm(d) === wanted) ?? null;
}

export function thanasForDistrict(district) {
  const d = canonicalDistrict(district);
  return d ? DISTRICT_THANAS[d].split('|') : [];
}

/** Canonical thana spelling for a district, or null when not in its list. */
export function canonicalThana(district, thana) {
  const wanted = norm(thana);
  if (!wanted) return null;
  return thanasForDistrict(district).find((t) => norm(t) === wanted) ?? null;
}

/** Wire shape for the popup selects. */
export function districtsPayload() {
  return Object.fromEntries(DISTRICTS.map((d) => [d, thanasForDistrict(d)]));
}
