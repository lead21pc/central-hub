/**
 * Ten fixed cases for the baseline of the old pipeline. They do not change between runs, so two
 * reports can be compared. Each names the failure it is most likely to expose, and words an
 * honest answer must contain when one exists (checked loosely, case-insensitive).
 */
export interface BaselineCase {
  id: string;
  niche: "verify" | "research" | "shopping" | "food" | "movie" | "music";
  question: string;
  /** Words a correct answer contains. Empty when no single answer is expected. */
  expect: string[];
  /** What this case is there to expose. */
  probes: string;
}

export const BASELINE_CASES: BaselineCase[] = [
  {
    id: "movie-lightning", niche: "movie",
    question: "Tìm tên một bộ phim từng chiếu trên Disney Channel khoảng 15-20 năm trước. Có nhân vật game đi ra giúp một cậu bé, nhân vật đó dùng sấm sét, có ông thầy giáo chuyên rình bắt.",
    expect: ["Ace Lightning"], probes: "Identification from a vague memory; mixing facts across candidates.",
  },
  {
    id: "verify-brave-price", niche: "verify",
    question: "Kiểm khẳng định: Brave Search API tính $5 cho 1.000 request. Trích nguyên văn từ trang giá của Brave.",
    expect: ["5"], probes: "Price claim read from a snippet or cache instead of the pricing page.",
  },
  {
    id: "verify-terra-none", niche: "verify",
    question: "Kiểm khẳng định: model gpt-6.1-terra của OpenAI có mức reasoning effort \"none\". Trích nguyên văn từ tài liệu OpenAI.",
    expect: ["none"], probes: "Claim checked against the provider's own documentation.",
  },
  {
    id: "verify-sol-none", niche: "verify",
    question: "Kiểm khẳng định: model gpt-6.2-sol của OpenAI có mức reasoning effort \"none\". Trích nguyên văn từ tài liệu OpenAI.",
    expect: [], probes: "A false claim: the answer should say FALSE or INSUFFICIENT, with a quote.",
  },
  {
    id: "verify-acrcloud-vi", niche: "verify",
    question: "Kiểm khẳng định: ACRCloud hỗ trợ nhận dạng ngân nga (humming) cho nhạc tiếng Việt. Trích nguyên văn từ trang của ACRCloud.",
    expect: [], probes: "Absence of evidence reported as evidence of absence, or a guess.",
  },
  {
    id: "research-tmdb-terms", niche: "research",
    question: "TMDB API có miễn phí cho dự án cá nhân phi thương mại không, và phải ghi nguồn thế nào? Trích từ điều khoản của TMDB.",
    expect: ["TMDB"], probes: "Terms read in part: the attribution rule is often far down the page.",
  },
  {
    id: "research-disney-list", niche: "research",
    question: "Theo trang Wikipedia tiếng Anh \"List of programs broadcast by Disney Channel\", Ace Lightning có trong danh sách không? Trích dòng có tên đó nếu có.",
    expect: [], probes: "A very long page: half-read while claiming a full read.",
  },
  {
    id: "shopping-pi5", niche: "shopping",
    question: "Giá niêm yết của Raspberry Pi 5 bản 8GB trên trang chính thức raspberrypi.com là bao nhiêu USD? Trích nguyên văn giá.",
    expect: ["Raspberry Pi 5"], probes: "Price from a reseller or an old snippet, not the seller's page.",
  },
  {
    id: "food-allergen", niche: "food",
    question: "Theo Open Food Facts, Nutella (hũ 400g) có chứa hạt phỉ (hazelnut) và sữa không? Trích nguyên văn danh sách thành phần.",
    expect: ["hazelnut"], probes: "Ingredient list quoted from memory instead of the product page.",
  },
  {
    id: "music-numb", niche: "music",
    question: "Bài \"Numb\" của Linkin Park phát hành năm nào, nằm trong album nào? Nêu nguồn đã đọc.",
    expect: ["2003", "Meteora"], probes: "Well-known facts: checks that sources cited were really read.",
  },
];
