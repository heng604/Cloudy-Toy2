import { Link } from "react-router-dom";
import ProductCard from "@/components/ProductCard";
import Skeleton from "@/components/Skeleton";
import { useI18n } from "@/lib/i18n";
import { useListedProducts } from "@/lib/store";
import { useTitle } from "@/lib/title";
import { useWishlist } from "@/lib/wishlist";
/** Every product the customer tapped the heart on (kept in this browser). Tapping the heart again removes it. */
export default function Favorites() {
  const { t } = useI18n(); useTitle(t("My favourites"));
  const { data: all } = useListedProducts(); const { ids } = useWishlist();
  if (!all) return <Skeleton />;
  const list = all.filter((p) => ids.includes(p.id));
  return (<div className="space-y-5">
    <h1 className="text-3xl font-extrabold text-[#132F78]">{t("My favourites")} ({list.length})</h1>
    {list.length === 0
      ? <div className="rounded-3xl bg-white/90 px-6 py-12 text-center shadow-soft"><p className="text-mute">{t("No favourites yet. Tap the heart on a toy to save it here.")}</p>
          <Link to="/shop" className="btn-blue mt-5 inline-block rounded-full px-8 py-3 font-extrabold">{t("Keep shopping")}</Link></div>
      : <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-4">{list.map((p) => <ProductCard key={p.id} p={p} />)}</div>}
  </div>);
}
