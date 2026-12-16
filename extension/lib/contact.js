// Contact details people publish themselves (bio text, business contact fields), plus a time zone
// from the phone's area code so calls can be planned. US and Canada numbers only.

// Area codes by time zone. Where a code spans two zones, it's listed under the zone most of its people are in.
const TZ_AREA_CODES = {
  EST: `203 475 860 959 302 202 771 239 305 321 352 386 407 448 561 656 689 727 754 772 786 813 850 863 904 941 954
    229 404 470 478 678 706 762 770 912 943 260 317 463 574 765 812 930 502 606 859 207 227 240 301 410 443 667
    339 351 413 508 617 774 781 857 978 231 248 269 313 517 586 616 679 734 810 906 947 989 603
    201 551 609 640 732 848 856 862 908 973 212 315 332 347 363 516 518 585 607 631 646 680 716 718 838 845 914 917 929 934
    252 336 472 704 743 828 910 919 980 984 216 220 234 283 326 330 380 419 436 440 513 567 614 740 937
    215 223 267 272 412 445 484 570 582 610 717 724 814 835 878 401 803 821 839 843 854 864 423 865 802
    276 434 540 571 686 703 757 804 826 948 304 681
    226 249 289 343 365 382 416 437 519 548 613 647 683 705 742 753 807 905 942
    263 354 367 418 438 450 468 514 579 581 819 873`,
  CST: `205 251 256 334 659 938 327 479 501 870 217 224 309 312 331 447 464 618 630 708 773 779 815 847 861 872
    219 270 364 319 515 563 641 712 316 620 785 913 225 318 337 504 985 218 320 507 612 651 763 952
    228 601 662 769 314 417 557 573 636 660 816 975 308 402 531 701 405 539 572 580 918 605
    615 629 731 901 931 210 214 254 281 325 346 361 409 430 432 469 512 682 713 726 737 806 817 830 832 903 936 940 945 956 972 979
    262 274 414 534 608 715 920 204 431 584 306 474 639`,
  MST: `480 520 602 623 928 303 719 720 970 983 208 986 406 505 575 385 435 801 307 915 368 403 587 780 825`,
  PST: `209 213 279 310 323 341 350 369 408 415 424 442 510 530 559 562 619 626 628 650 657 661 669 707 714 747 760
    805 818 820 831 840 858 909 916 925 949 951 702 725 775 458 503 541 971 206 253 360 425 509 564
    236 250 257 604 672 778`,
  AST: "506 782 902 428",
  NST: "709",
  AKST: "907",
  HST: "808",
};
const AREA_TZ = Object.fromEntries(
  Object.entries(TZ_AREA_CODES).flatMap(([tz, codes]) => codes.trim().split(/\s+/).map((c) => [c, tz]))
);

// Canadian area codes (the rest of the table, plus 907 Alaska and 808 Hawaii, are US).
const CANADA = new Set(`204 226 236 249 250 257 263 289 306 343 354 365 367 368 382 403 416 418 428 431 437 438 450 468 474
  506 514 519 548 579 581 584 587 604 613 639 647 672 683 705 709 742 753 778 780 782 807 819 825 867 873 902 905 942`
  .trim().split(/\s+/));

/** "United States" or "Canada" from the phone's area code, or "" if unknown. */
export function phoneCountry(phone) {
  const area = (phone || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "").slice(0, 3);
  if (CANADA.has(area)) return "Canada";
  return AREA_TZ[area] ? "United States" : "";
}

const PHONE_RE = /(?:\+?1[\s.\-]?)?\(?([2-9]\d{2})\)?[\s.\-]?([2-9]\d{2})[\s.\-]?(\d{4})(?!\d)/g;
const EMAIL_RE = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g;

/** "(954) 615-7935" style, or null if it isn't a plausible US/Canada number. */
export function formatPhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(digits)) return null;
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}

export function timeZoneFor(phone) {
  const area = (phone || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "").slice(0, 3);
  return AREA_TZ[area] || "";
}

/** Phones and emails written in free text (a bio, a comment). */
export function extractContacts(text) {
  const phones = new Set();
  for (const m of String(text || "").matchAll(PHONE_RE)) {
    const p = formatPhone(m[0]);
    if (p) phones.add(p);
  }
  const emails = new Set((String(text || "").match(EMAIL_RE) || []).map((e) => e.toLowerCase()));
  return { phones: [...phones], emails: [...emails] };
}
